// Server-only chart preview, insertion, replay projection, and media hook.
const SIAC42_CHART_RPC_ = new Set(['siac42ChartPreview', 'siac42ChartInsert']);

function siac42ChartRequest_(action, payload) {
  if (!SIAC42_CHART_RPC_.has(action)) siacFail_('INVALID_ACTION', 'Operación no reconocida.');
  const common = ['reportId', 'editionId', 'expectedRevision', 'programId', 'sectionId',
    'anchorId', 'revision', 'kind', 'source', 'columns'];
  const required = action === 'siac42ChartInsert' ? [...common, 'operationId'] : common;
  if (!siacHasOnlyFields_(payload, [...required, 'options']) ||
      required.some(key => !siacOwn_(payload, key) || payload[key] === undefined)) {
    siacInput_('la solicitud de gráfico');
  }
  siacWorkflowUuid_(payload.reportId, 'el informe');
  siacWorkflowUuid_(payload.editionId, 'la edición');
  if (action === 'siac42ChartInsert') siacWorkflowUuid_(payload.operationId, 'la operación');
  siacWorkflowRevision_(payload.expectedRevision);
  siacWorkflowRevision_(payload.revision);
  siacLabel_(payload.programId, 'el programa');
  siacLabel_(payload.sectionId, 'la sección');
  siacLabel_(payload.anchorId, 'el ancla');
}

function siac42ChartCommandInput_(entry, payload, layouts) {
  const { programId, sectionId, anchorId, revision, kind, source, columns, options } = payload;
  if (!siacObject_(source) || !['table', 'manual'].includes(source.kind)) siac42ChartInvalid_();
  if (source.kind === 'table') {
    if (!siacHasOnlyFields_(source, ['kind', 'tableId'])) siac42ChartInvalid_();
    siac42ChartId_(source.tableId);
  }
  const section = entry.sections.get(sectionId), anchor = entry.sections.get(anchorId);
  if (!section || !anchor) siacNotFound_();
  if (source.kind === 'manual') {
    if (sectionId !== anchorId) siacNotFound_();
  } else {
    const layout = siacReportLayout_(entry, layouts);
    const template = (layout?.[sectionId]?.tables ?? []).find(item => item.id === source.tableId);
    if (!template || (template.anchorId ?? sectionId) !== anchorId) siacNotFound_();
  }
  return {
    programId, sectionId, anchorId, revision, kind,
    source: source.kind === 'table' ? { kind: 'table', tableId: source.tableId } : source,
    columns,
    ...(options === undefined ? {} : { options }),
  };
}

function siac42ChartResolveSnapshot_(entry, input, chartId, layouts) {
  const { sectionId, anchorId, kind, source, columns, options } = input;
  const section = entry.sections.get(sectionId);
  let resolvedSource = source;
  if (source.kind === 'table') {
    const layout = siacReportLayout_(entry, layouts);
    const template = (layout?.[sectionId]?.tables ?? []).find(item => item.id === source.tableId);
    if (!template || (template.anchorId ?? sectionId) !== anchorId) siacNotFound_();
    const saved = (section.tables ?? []).find(item => item.templateId === template.id);
    if (!saved || !Array.isArray(saved.rows) || !saved.rows.length) {
      siacFail_('INVALID_STATE', 'La tabla seleccionada no tiene filas diligenciadas.');
    }
    resolvedSource = { kind: 'table', tableId: template.id, headers: template.headers, rows: saved.rows };
  }
  return siac42ChartSnapshot_({
    chartId, sectionId: anchorId, version: 1, kind, source: resolvedSource, columns, options,
  });
}

function siac42ChartHasDirectScope_(entry, principal, sectionId, anchorId) {
  const direct = id => {
    const section = entry.sections.get(id);
    return Boolean(section && siacGmailForReport_(entry, principal, 'author', id) &&
      siacWorkflowAssignees_(section).includes(principal.journalActorKey));
  };
  return direct(sectionId) && direct(anchorId);
}

function siac42ChartGateway_(runtime, action, payload, token) {
  if (typeof runtime?.requireConfig === 'function') runtime.requireConfig();
  if (typeof token !== 'string' || !token) siacFail_('UNAUTHENTICATED', 'No hay una sesión autorizada para este piloto.');
  siac42ChartRequest_(action, payload);
  return runtime.journalTransaction((events, append, store) => {
    const registry = runtime.registry.state(store);
    const checkSession = () => siacGmailSession_(runtime, token, store, registry);
    const principal = checkSession();
    const state = siacReplay_(events);
    const entry = state.reports.get(payload.reportId);
    if (!entry || entry.report.programId !== payload.programId || !entry.workflow) siacNotFound_();
    const edition = siacWorkflowEdition_(entry.workflow, payload.editionId);
    if (!entry.sections.has(payload.sectionId) || !entry.sections.has(payload.anchorId)) siacNotFound_();
    if (!siac42ChartHasDirectScope_(entry, principal, payload.sectionId, payload.anchorId)) siacNotFound_();

    const current = siacWorkflowCurrent_(entry.workflow);
    if (edition !== current || !siacWorkflowEditable_(edition)) {
      siacFail_('INVALID_STATE', 'La edición no admite cambios.');
    }

    const actor = { email: principal.journalActorKey, role: 'contributor' };
    const layouts = siacGmailLayouts_;
    if (action === 'siac42ChartPreview') {
      const input = siac42ChartCommandInput_(entry, payload, layouts);
      if (payload.expectedRevision !== entry.workflow.revision ||
          payload.revision !== entry.sections.get(payload.sectionId).revision) {
        siacFail_('CONFLICT', 'La edición o revisión cambió; vuelva a cargar el informe.');
      }
      const snapshot = siac42ChartResolveSnapshot_(entry, input, Utilities.getUuid(), layouts);
      const preview = siac42ChartPreview_(snapshot);
      const text = siacGmailText_(runtime.config);
      const redacted = {
        kind: preview.kind,
        headers: preview.headers.map(text),
        rows: preview.rows.map(([label, ...values]) => [text(label), ...values]),
        options: {
          ...preview.options,
          title: text(preview.options.title),
          xTitle: text(preview.options.xTitle),
          yTitle: text(preview.options.yTitle),
        },
      };
      checkSession();
      return { reportId: payload.reportId, editionId: payload.editionId,
        sectionId: payload.sectionId, anchorId: payload.anchorId, preview: redacted };
    }

    const commandKeys = siacWorkflowCommandKeys_(entry, payload);
    const prior = entry.workflow.operations.get(siacWorkflowOperationKey_(actor, commandKeys));
    let input;
    try {
      input = siac42ChartCommandInput_(entry, payload, layouts);
    } catch (error) {
      if (prior && error instanceof SiacError_ && error.code === 'INVALID_INPUT') {
        siacFail_('CONFLICT', 'La clave de operación ya se usó con otros valores.');
      }
      throw error;
    }
    const command = { ...commandKeys, input };
    if (prior) {
      let validPrior = prior.action === action;
      if (validPrior) {
        try {
          siac42ChartResolveSnapshot_(entry, input, Utilities.getUuid(), layouts);
          validPrior = siacWorkflowEqual_(prior.command, command);
        } catch (error) {
          if (error instanceof SiacError_ && error.code === 'INVALID_INPUT') validPrior = false;
          else throw error;
        }
      }
      if (!validPrior) siacFail_('CONFLICT', 'La clave de operación ya se usó con otros valores.');
      checkSession();
      return prior.receipt;
    }
    if (payload.expectedRevision !== entry.workflow.revision ||
        payload.revision !== entry.sections.get(payload.sectionId).revision) {
      siacFail_('CONFLICT', 'La edición o revisión cambió; vuelva a cargar el informe.');
    }
    const eventId = Utilities.getUuid();
    if (state.eventIds.has(eventId)) siacFail_('CONFLICT', 'Colisión en el identificador del evento.');
    const chart = siac42ChartResolveSnapshot_(entry, input, eventId, layouts);
    siac42ChartPreview_(chart);
    siacRequireEventCapacity_(events, runtime.config.eventCapacity);
    const event = {
      v: 3, id: eventId, at: new Date().toISOString(), actor, action,
      data: { command, chart },
    };
    const receipt = siac42ProjectChartEvent_(state, event);
    checkSession();
    append(event);
    checkSession();
    return receipt;
  });
}

function siac42ProjectChartEvent_(state, event) {
  const { v, id, at, actor, action, data } = event ?? {};
  if (v !== 3 || action !== 'siac42ChartInsert' ||
      !siacHasOnlyFields_(event, ['v', 'id', 'at', 'actor', 'action', 'data']) ||
      siacUuid_(id) !== id || !Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at ||
      !siacHasOnlyFields_(actor, ['email', 'role']) || actor.role !== 'contributor' ||
      siacEmail_(actor.email) !== actor.email ||
      !siacHasOnlyFields_(data, ['command', 'chart']) ||
      !siacHasOnlyFields_(data.command, [...SIAC_WORKFLOW_COMMAND_FIELDS_, 'input'])) {
    throw new Error('Evento inválido.');
  }
  const { command, chart } = data;
  if (siacUuid_(command.operationId) !== command.operationId) throw new Error('Evento inválido.');
  const entry = siacReport_(state, command), workflow = entry.workflow;
  if (!workflow || !siacObject_(command.input) || command.input.programId !== entry.report.programId) {
    throw new Error('Evento inválido.');
  }
  const edition = siacWorkflowCheckCurrent_(workflow, command);
  siacWorkflowRequireEditable_(edition);
  const key = siacWorkflowOperationKey_(actor, command);
  if (workflow.operations.has(key)) throw new Error('Evento inválido.');
  const allowedInput = ['programId', 'sectionId', 'anchorId', 'revision', 'kind', 'source', 'columns'];
  if (!siacHasOnlyFields_(command.input, [...allowedInput, 'options']) ||
      allowedInput.some(field => !siacOwn_(command.input, field) || command.input[field] === undefined)) {
    throw new Error('Evento inválido.');
  }
  const { sectionId, anchorId, revision } = command.input;
  const section = entry.sections.get(sectionId), anchor = entry.sections.get(anchorId);
  if (!section || !anchor || revision !== section.revision ||
      !siacWorkflowAssignees_(section).includes(actor.email) ||
      !siacWorkflowAssignees_(anchor).includes(actor.email)) {
    throw new Error('Evento inválido.');
  }
  if (!siacObject_(command.input.source) || !['table', 'manual'].includes(command.input.source.kind)) {
    throw new Error('Evento inválido.');
  }
  if (command.input.source.kind === 'table' && !siacHasOnlyFields_(command.input.source, ['kind', 'tableId'])) {
    throw new Error('Evento inválido.');
  }
  const expected = siac42ChartResolveSnapshot_(entry, command.input, id, siacGmailLayouts_);
  if (!siacWorkflowEqual_(chart, expected)) throw new Error('Evento inválido.');
  if (workflow.charts == null) workflow.charts = new Map();
  workflow.charts.set(id, { chart, author: actor.email, sectionId, anchorId });
  workflow.revision++;
  const receipt = {
    chartId: id, reportId: entry.report.id, editionId: edition.editionId,
    revision: workflow.revision, sectionId, sectionRevision: section.revision, operationId: command.operationId,
  };
  workflow.operations.set(key, { action, command, receipt });
  return receipt;
}

function siac42PrepareEditionMedia_(edition, model, ports = {}) {
  const charts = [...(edition?.snapshot?.charts ?? [])];
  return siac42PrepareDocumentMedia_(model, { ...ports, charts });
}

function siac42ExportEditionMedia_(runtime, token, payload, model, editionObj, reauthorize) {
  const format = payload.format;
  const output = SIAC_GOOGLE_EXPORT_FORMATS_.get(format);
  if (!output) siacInput_('el formato');
  const logo = siacGoogleExportLogo_();
  const manifests = new Map();
  const blobItems = model.evidenceIndex.filter(item => item.kind === 'blob');
  if (blobItems.length) {
    siacGmailInJournal_(runtime, token, 'evidenceDownload', {
      reportId: payload.reportId, editionId: payload.editionId, source: 'frozen',
      evidenceId: blobItems[0].evidenceId, versionId: blobItems[0].versionId,
    }, ({ access }) => {
      if (!access.frozen || access.edition?.editionId !== payload.editionId) siacNotFound_();
      for (const item of blobItems) {
        const resolved = siacGmailResolveDownload_(access, {
          evidenceId: item.evidenceId, versionId: item.versionId,
        });
        if (!siacWorkspaceDownloadManifest_(resolved)) siacMediaEvidenceUnavailable_();
        manifests.set(`${item.evidenceId}:${item.versionId}`,
          siacWorkspaceProjectKeys_(resolved, ['storageId', 'mimeType', 'byteLength', 'sha256']));
      }
    });
    runtime.requirePrivateCustody();
  }
  const readEvidence = key => {
    const manifest = manifests.get(`${key.evidenceId}:${key.versionId}`);
    if (!manifest) siacMediaEvidenceUnavailable_();
    const bytes = siacWorkspaceDriveStore_(runtime.config).read(manifest);
    return {
      bytes: siacWorkspaceDriveVerifiedBytes_(bytes, manifest, 'EVIDENCE_UNAVAILABLE'),
      manifest: siacWorkspaceProjectKeys_(manifest, ['mimeType', 'byteLength', 'sha256']),
    };
  };
  const plan = siac42PrepareEditionMedia_(editionObj, model, {
    privateIdentifiers: siacGmailPrivateIdentifiers_(runtime.config),
    reauthorize,
    readEvidence,
  });
  if (blobItems.length) reauthorize();
  const document = siacGmailOpenPrivateDocument_(runtime, reauthorize);
  const id = document.getId();
  if (!siacWorkspaceDriveId_(id)) siacWorkspaceExportUnavailable_();
  const verify = () => {
    siacWorkspaceVerifyPrivateDocument_(runtime.config, id);
    reauthorize();
  };
  verify();
  const body = document.getBody();
  verify();
  siac42RenderEditionWithMedia_(body, plan, logo, reauthorize);
  siacGoogleExportParagraph_(document.addFooter(), SIAC_GOOGLE_EDITION_NOTICE_,
    siacGoogleExportStyle_(10, SIAC_GOOGLE_EXPORT_NAVY_, true));
  verify();
  document.saveAndClose();
  verify();
  const url = `${SIAC_GOOGLE_DRIVE_FILES_}${encodeURIComponent(id)}/export?mimeType=${encodeURIComponent(output.mimeType)}`;
  const oauth = ScriptApp.getOAuthToken();
  if (!siacGmailAscii_(oauth, 8192)) siacWorkspaceExportUnavailable_();
  verify();
  const response = UrlFetchApp.fetch(url, {
    method: 'get', headers: { Authorization: `Bearer ${oauth}` },
    followRedirects: false, validateHttpsCertificates: true, muteHttpExceptions: true,
  });
  if (response.getResponseCode() !== 200) siacWorkspaceExportUnavailable_();
  const bytes = response.getContent();
  if (!Array.isArray(bytes) || bytes.length <= output.signature.length ||
      bytes.length > SIAC_WORKSPACE_MAX_EXPORT_BYTES_ || !siacGoogleExportHasPrefix_(bytes, output.signature)) {
    siacWorkspaceExportUnavailable_();
  }
  verify();
  if (plan.originals.length) {
    const zip = siac42PackageEdition_(plan, format, bytes, reauthorize);
    return { filename: 'edicion-siac.zip', mimeType: 'application/zip', base64: Utilities.base64Encode(zip.getBytes()) };
  }
  return { filename: `edicion-siac.${format}`, mimeType: output.mimeType, base64: Utilities.base64Encode(bytes) };
}
