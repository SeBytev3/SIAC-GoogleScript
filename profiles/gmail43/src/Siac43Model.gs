// SIAC 4.3 Evaluation Model Administration (Macrostructures & Matrix Acuerdo 01).
// Compatible with Google Apps Script V8 / ES2020 subset (gas-syntax-guard.cjs).

const SIAC43_MODEL_ACTIONS_ = new Set([
  'siac43ModelMutate',
  'siac43ModelReconcile',
  'siac43ModelPropagateDrafts',
]);

const SIAC43_MAX_MATRIX_ASPECTS_ = 250;
const SIAC43_MAX_ASPECTS_PER_CHAR_ = 50;

const SIAC43_MODEL_MUTATIONS_ = new Set([
  'macroAspectUpdate',
  'macroAspectCreate',
  'macroAspectReorder',
  'macroAspectToggle',
  'matrixAspectUpdate',
  'matrixAspectCreate',
  'matrixAspectReorder',
  'matrixAspectToggle',
  'matrixAspectDeleteCustom',
]);

const SIAC43_MODEL_MUTATION_FIELDS_ = new Map([
  ['macroAspectUpdate', {
    required: ['macrostructureId', 'nodeId'],
    optional: ['title', 'guidance', 'defaultAreaIds', 'defaultAssigneeKeys'],
  }],
  ['macroAspectCreate', {
    required: ['macrostructureId', 'parentId', 'title'],
    optional: ['guidance', 'defaultAreaIds', 'defaultAssigneeKeys'],
  }],
  ['macroAspectReorder', {
    required: ['macrostructureId', 'parentId', 'orderedNodeIds'],
    optional: [],
  }],
  ['macroAspectToggle', {
    required: ['macrostructureId', 'nodeId', 'active'],
    optional: [],
  }],
  ['matrixAspectUpdate', {
    required: ['aspectCode'],
    optional: ['text', 'leadAreas', 'supportAreas', 'recommendationIds', 'suggestedAssignees'],
  }],
  ['matrixAspectCreate', {
    required: ['characteristicCode', 'text'],
    optional: ['leadAreas', 'supportAreas', 'recommendationIds', 'suggestedAssignees'],
  }],
  ['matrixAspectReorder', {
    required: ['characteristicCode', 'orderedAspectCodes'],
    optional: [],
  }],
  ['matrixAspectToggle', {
    required: ['aspectCode', 'active'],
    optional: [],
  }],
  ['matrixAspectDeleteCustom', {
    required: ['aspectCode'],
    optional: [],
  }],
]);

const SIAC43_MODEL_RECONCILE_DECISIONS_ = new Set([
  'keep_admin',
  'adopt_official',
  'merge',
]);

function siac43EnsureModelState_(state) {
  if (!state.model43) {
    state.model43 = {
      revision: 0,
      operations: new Map(),
      macro: {
        overrides: new Map(),
        customNodes: new Map(),
        orders: new Map(),
        nextCustomSeq: new Map(),
      },
      matrix: {
        overrides: new Map(),
        customAspects: new Map(),
        orders: new Map(),
        nextCustomSeq: 1,
      },
      draftPropagations: [],
      history: [],
    };
  }
  return state.model43;
}

function siac43NormalizeAspectKey_(value) {
  if (typeof value !== 'string') return '';
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim().replace(/\s+/g, ' ');
}

function siac43CatalogDigest_(text) {
  const input = typeof text === 'string' ? text : JSON.stringify(text);
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, input, Utilities.Charset.UTF_8);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += (bytes[i] & 255).toString(16).padStart(2, '0');
  }
  return hex;
}

function siac43MacroNodeDigest_(node) {
  return siac43CatalogDigest_(JSON.stringify({
    id: node.id,
    parentId: node.parentId,
    title: node.title,
    kind: node.kind,
    guidance: node.guidance || '',
  }));
}

function siac43MatrixAspectDigest_(asp) {
  return siac43CatalogDigest_(JSON.stringify({
    code: asp.code,
    characteristicNumber: asp.characteristicNumber,
    text: asp.text,
    leadAreas: asp.leadAreas || [],
    supportAreas: asp.supportAreas || [],
    recommendationIds: asp.recommendationIds || [],
  }));
}

function siac43MacroKey_(macrostructureId, id) {
  return `${macrostructureId}:${id}`;
}

function siac43EffectiveCatalog_(state, options) {
  const includeInactive = Boolean(options && options.includeInactive);
  const includeArchived = Boolean(options && options.includeArchived);
  const includeAdminMeta = Boolean(options && options.includeAdminMeta);
  const baseCatalog = (options && options.baseCatalog) ? options.baseCatalog : siacCatalog_();
  const model = state && state.model43 ? state.model43 : null;
  const usageStats = includeAdminMeta ? ((options && options.usageStats) || siac43ModelUsageStats_(state)) : null;

  return baseCatalog.map(template => {
    const tId = template.id;
    const groupedAspects = new Map();
    const registerAspect = (parentId, item) => {
      if (!groupedAspects.has(parentId)) groupedAspects.set(parentId, []);
      groupedAspects.get(parentId).push(item);
    };

    for (const node of template.nodes) {
      if (node.kind !== 'aspect') continue;
      const ovKey = siac43MacroKey_(tId, node.id);
      const ov = model ? model.macro.overrides.get(ovKey) : null;
      const effTitle = ov && ov.title !== undefined ? ov.title : node.title;
      const effGuidance = ov && ov.guidance !== undefined ? ov.guidance : node.guidance;
      const active = ov && ov.active !== undefined ? ov.active !== false : true;
      const item = {
        id: node.id,
        parentId: node.parentId,
        title: effTitle,
        kind: 'aspect',
        ...(effGuidance === undefined ? {} : { guidance: effGuidance }),
        ...(node.sourceParagraph === undefined ? {} : { sourceParagraph: node.sourceParagraph }),
        _active: active,
      };
      if (includeAdminMeta) {
        item.active = active;
        item.origin = 'official';
        item.deletable = false;
        item.officialTitle = node.title;
        item.officialGuidance = node.guidance === undefined ? '' : node.guidance;
        item.defaultAreaIds = ov && ov.defaultAreaIds ? [...ov.defaultAreaIds] : [];
        item.defaultAssigneeKeys = ov && ov.defaultAssigneeKeys ? [...ov.defaultAssigneeKeys] : [];
        item.customized = Boolean(ov);
        item.usageCount = usageStats.macroNodes.get(node.id)?.total ?? 0;
        if (ov && ov.updatedBy) item.updatedBy = ov.updatedBy;
        if (ov && ov.updatedAt) item.updatedAt = ov.updatedAt;
      }
      registerAspect(node.parentId, item);
    }

    if (model) {
      for (const custom of model.macro.customNodes.values()) {
        if (custom.macrostructureId !== tId) continue;
        if (!includeArchived && custom.archived === true) continue;
        const active = custom.active !== false;
        const item = {
          id: custom.id,
          parentId: custom.parentId,
          title: custom.title,
          kind: 'aspect',
          ...(custom.guidance === undefined || custom.guidance === '' ? {} : { guidance: custom.guidance }),
          _active: active,
        };
        if (includeAdminMeta) {
          item.active = active;
          item.origin = 'custom';
          item.deletable = false;
          item.officialTitle = null;
          item.officialGuidance = null;
          item.defaultAreaIds = [...(custom.defaultAreaIds || [])];
          item.defaultAssigneeKeys = [...(custom.defaultAssigneeKeys || [])];
          item.customized = false;
          item.usageCount = usageStats.macroNodes.get(custom.id)?.total ?? 0;
          if (custom.archived === true) item.archived = true;
          if (custom.createdBy) item.createdBy = custom.createdBy;
          if (custom.createdAt) item.createdAt = custom.createdAt;
          if (custom.updatedBy) item.updatedBy = custom.updatedBy;
          if (custom.updatedAt) item.updatedAt = custom.updatedAt;
        }
        registerAspect(custom.parentId, item);
      }
    }

    const orderedGroup = parentId => {
      const list = groupedAspects.get(parentId);
      if (!list || !list.length) return [];
      const orderKey = siac43MacroKey_(tId, parentId);
      const customOrder = model ? model.macro.orders.get(orderKey) : null;
      let sorted = list;
      if (Array.isArray(customOrder) && customOrder.length) {
        const byId = new Map(list.map(x => [x.id, x]));
        const seen = new Set();
        sorted = [];
        for (const id of customOrder) {
          if (byId.has(id) && !seen.has(id)) {
            seen.add(id);
            sorted.push(byId.get(id));
          }
        }
        for (const item of list) {
          if (!seen.has(item.id)) sorted.push(item);
        }
      }
      return sorted
        .filter(item => includeInactive || item._active)
        .map(item => {
          const copy = { ...item };
          delete copy._active;
          return copy;
        });
    };

    const emittedParents = new Set();
    const effectiveNodes = [];
    for (const node of template.nodes) {
      if (node.kind === 'aspect') continue;
      const baseCopy = { ...node };
      if (includeAdminMeta) {
        baseCopy.active = true;
        baseCopy.origin = 'official';
        baseCopy.deletable = false;
        baseCopy.usageCount = usageStats.macroNodes.get(node.id)?.total ?? 0;
      }
      effectiveNodes.push(baseCopy);
      emittedParents.add(node.id);
      const kids = orderedGroup(node.id);
      for (const kid of kids) effectiveNodes.push(kid);
    }

    for (const parentId of groupedAspects.keys()) {
      if (emittedParents.has(parentId)) continue;
      const kids = orderedGroup(parentId);
      for (const kid of kids) effectiveNodes.push(kid);
    }

    return {
      ...template,
      nodes: effectiveNodes,
    };
  });
}

function siac43PrepareReportLayout_(layout, sections) {
  if (!siacObject_(layout)) return layout;
  const baseParentById = new Map();
  for (const template of siacCatalog_()) {
    for (const node of template.nodes) {
      if (!baseParentById.has(node.id)) baseParentById.set(node.id, node.parentId);
    }
  }

  const resolveActiveAnchor = (startId, fallbackId) => {
    if (sections.has(startId)) return startId;
    const seen = new Set();
    let cur = baseParentById.get(startId) ?? null;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (sections.has(cur)) return cur;
      cur = baseParentById.get(cur) ?? (sections.get(cur) ? sections.get(cur).parentId : null);
    }
    return sections.has(fallbackId) ? fallbackId : null;
  };

  const prepared = Object.create(null);
  for (const [id, descriptor] of Object.entries(layout)) {
    if (!sections.has(id) || !siacObject_(descriptor)) continue;
    const nextDesc = {};
    if (siacOwn_(descriptor, 'number')) nextDesc.number = descriptor.number;
    if (siacOwn_(descriptor, 'tables') && Array.isArray(descriptor.tables)) {
      nextDesc.tables = descriptor.tables.map(table => {
        if (!siacObject_(table)) return table;
        const hasAnchor = siacOwn_(table, 'anchorId') && table.anchorId !== undefined;
        if (hasAnchor && !sections.has(table.anchorId)) {
          const reanchored = resolveActiveAnchor(table.anchorId, id);
          if (reanchored) return { ...table, anchorId: reanchored };
          const withoutAnchor = { ...table };
          delete withoutAnchor.anchorId;
          return withoutAnchor;
        }
        return { ...table };
      });
    }
    prepared[id] = nextDesc;
  }
  return prepared;
}

function siac43ModelUsageStats_(state) {
  const macroNodes = new Map();
  const matrixSets = new Map();

  const ensureMacro = id => {
    if (!macroNodes.has(id)) {
      macroNodes.set(id, { reportCount: 0, contentCount: 0, assignmentCount: 0, frozenCount: 0, total: 0 });
    }
    return macroNodes.get(id);
  };
  const markMatrix = (code, key) => {
    if (!code || typeof code !== 'string') return;
    if (!matrixSets.has(code)) matrixSets.set(code, new Set());
    matrixSets.get(code).add(key);
  };

  if (state && state.reports) {
    // Los informes archivados no son dianas de borrador, pero conservan sus vínculos.
    for (const entry of state.reports.values()) {
      const repId = entry.report.id;
      const wf = entry.workflow;

      for (const sec of entry.sections.values()) {
        const m = ensureMacro(sec.id);
        m.reportCount++;
        const hasContent = Boolean(sec.content && sec.content.trim()) ||
          Boolean(sec.tables && sec.tables.some(t => Array.isArray(t.rows) && t.rows.length > 0)) ||
          Boolean(sec.references && sec.references.length > 0);
        if (hasContent) m.contentCount++;
        const assignees = siacWorkflowAssignees_(sec);
        if (assignees.length) m.assignmentCount++;
        if (hasContent || assignees.length) m.total++;

        if (Array.isArray(sec.matrixAspectIds)) {
          for (const code of sec.matrixAspectIds) {
            markMatrix(code, `assign:${repId}:${sec.id}`);
          }
        }
      }

      if (wf) {
        if (wf.matrixAssignments) {
          for (const [secId, meta] of wf.matrixAssignments.entries()) {
            for (const code of meta.aspectIds || []) {
              markMatrix(code, `assign:${repId}:${secId}`);
            }
            for (let i = 0; i < (meta.history || []).length; i++) {
              const h = meta.history[i];
              for (const code of h.aspectIds || []) {
                markMatrix(code, `assign-hist:${repId}:${secId}:${i}`);
              }
            }
          }
        }
        if (wf.matrixSyncs) {
          for (const [secId, syncs] of wf.matrixSyncs.entries()) {
            for (const s of syncs || []) {
              for (const code of s.aspectIds || []) {
                markMatrix(code, `sync:${repId}:${secId}:${s.operationId}`);
              }
            }
          }
        }
        if (wf.evidence) {
          for (const ev of wf.evidence.values()) {
            for (const secId of ev.heads.keys()) {
              ensureMacro(secId).total++;
            }
          }
        }
        if (wf.editions) {
          for (const ed of wf.editions.values()) {
            if (!ed.snapshot || !ed.snapshot.sections) continue;
            for (const fSec of ed.snapshot.sections.values()) {
              const m = ensureMacro(fSec.id);
              m.frozenCount++;
              m.total++;
              for (const code of fSec.matrixAspectIds || []) {
                markMatrix(code, `frozen:${repId}:${ed.editionId}:${fSec.id}`);
              }
            }
          }
        }
      }
    }
  }

  const matrixAspects = new Map();
  for (const [code, keys] of matrixSets.entries()) {
    matrixAspects.set(code, keys.size);
  }
  return { macroNodes, matrixAspects };
}

function siac43BuildAreaRoles_(leadAreas, supportAreas) {
  const roles = {};
  for (const area of supportAreas || []) roles[area] = 'A';
  for (const area of leadAreas || []) roles[area] = 'L';
  return roles;
}

function siac43EffectiveMatrix_(state, options) {
  const base = (options && options.baseMatrix) ? options.baseMatrix : siac43MatrixData_();
  const includeAdminMeta = options && options.includeAdminMeta !== undefined ? Boolean(options.includeAdminMeta) : true;
  const usageStats = includeAdminMeta
    ? ((options && options.usageStats) ? options.usageStats : siac43ModelUsageStats_(state))
    : null;
  const model = state && state.model43 ? state.model43 : null;
  const includeInactive = options && options.includeInactive !== undefined ? Boolean(options.includeInactive) : true;
  const includeArchived = Boolean(options && options.includeArchived);

  const byChar = new Map();
  const charCodeByNum = new Map();
  for (const ch of base.characteristics) {
    byChar.set(ch.code, []);
    charCodeByNum.set(ch.number, ch.code);
  }

  for (const asp of base.aspects) {
    const ov = model ? model.matrix.overrides.get(asp.code) : null;
    const text = ov && ov.text !== undefined ? ov.text : asp.text;
    const leadAreas = ov && ov.leadAreas !== undefined ? [...ov.leadAreas] : [...(asp.leadAreas || [])];
    const supportAreas = ov && ov.supportAreas !== undefined ? [...ov.supportAreas] : [...(asp.supportAreas || [])];
    const recommendationIds = ov && ov.recommendationIds !== undefined
      ? [...ov.recommendationIds]
      : [...(asp.recommendationIds || [])];
    const active = ov && ov.active !== undefined ? ov.active !== false : true;
    const characteristicCode = charCodeByNum.get(asp.characteristicNumber);

    const item = {
      ...asp,
      characteristicCode,
      text,
      leadAreas,
      supportAreas,
      areaRoles: siac43BuildAreaRoles_(leadAreas, supportAreas),
      recommendationIds,
      recommendationCount: recommendationIds.length,
      active,
      origin: 'official',
    };
    if (includeAdminMeta) {
      item.officialText = asp.text;
      item.suggestedAssignees = ov && ov.suggestedAssignees !== undefined ? [...ov.suggestedAssignees] : [];
      item.deletable = false;
      item.customized = Boolean(ov);
      item.usageCount = usageStats.matrixAspects.get(asp.code) ?? 0;
      if (ov && ov.updatedBy) item.updatedBy = ov.updatedBy;
      if (ov && ov.updatedAt) item.updatedAt = ov.updatedAt;
    }
    if (byChar.has(characteristicCode)) {
      byChar.get(characteristicCode).push(item);
    }
  }

  if (model) {
    for (const custom of model.matrix.customAspects.values()) {
      if (!includeArchived && custom.archived === true) continue;
      const item = {
        ...custom,
        leadAreas: [...(custom.leadAreas || [])],
        supportAreas: [...(custom.supportAreas || [])],
        areaRoles: siac43BuildAreaRoles_(custom.leadAreas, custom.supportAreas),
        recommendationIds: [...(custom.recommendationIds || [])],
        recommendationCount: (custom.recommendationIds || []).length,
        active: custom.active !== false,
        origin: 'custom',
      };
      if (includeAdminMeta) {
        const usageCount = usageStats.matrixAspects.get(custom.code) ?? 0;
        item.suggestedAssignees = [...(custom.suggestedAssignees || [])];
        item.officialText = null;
        item.deletable = usageCount === 0;
        item.customized = false;
        item.usageCount = usageCount;
      } else {
        delete item.suggestedAssignees;
        delete item.usageCount;
        delete item.deletable;
        delete item.customized;
        delete item.officialText;
        delete item.createdBy;
        delete item.createdAt;
        delete item.updatedBy;
        delete item.updatedAt;
      }
      if (byChar.has(item.characteristicCode)) {
        byChar.get(item.characteristicCode).push(item);
      }
    }
  }

  const orderedAspects = [];
  const factorCounts = new Map();
  const factorActiveCounts = new Map();
  const nextCharacteristics = base.characteristics.map(ch => {
    const rawList = byChar.get(ch.code) || [];
    const customOrder = model ? model.matrix.orders.get(ch.code) : null;
    let sorted = rawList;
    if (Array.isArray(customOrder) && customOrder.length) {
      const mapByCode = new Map(rawList.map(a => [a.code, a]));
      const seen = new Set();
      sorted = [];
      for (const code of customOrder) {
        if (mapByCode.has(code) && !seen.has(code)) {
          seen.add(code);
          sorted.push(mapByCode.get(code));
        }
      }
      for (const a of rawList) {
        if (!seen.has(a.code)) sorted.push(a);
      }
    }
    const visible = sorted.filter(a => includeInactive || a.active !== false);
    for (const a of visible) {
      orderedAspects.push(a);
      factorCounts.set(a.factorNumber, (factorCounts.get(a.factorNumber) ?? 0) + 1);
      if (a.active !== false) {
        factorActiveCounts.set(a.factorNumber, (factorActiveCounts.get(a.factorNumber) ?? 0) + 1);
      }
    }
    return {
      ...ch,
      aspectNumbers: visible.map(a => a.number),
      aspectCodes: visible.map(a => a.code),
    };
  });

  const nextFactors = base.factors.map(f => ({
    ...f,
    areaRoles: { ...f.areaRoles },
    aspectCount: factorCounts.get(f.number) ?? 0,
    activeAspectCount: factorActiveCounts.get(f.number) ?? 0,
  }));

  let leadMarkers = 0;
  let supportMarkers = 0;
  let activeAspects = 0;
  let customAspects = 0;
  for (const asp of orderedAspects) {
    leadMarkers += (asp.leadAreas || []).length;
    supportMarkers += (asp.supportAreas || []).length;
    if (asp.active !== false) activeAspects++;
    if (asp.origin === 'custom') customAspects++;
  }

  return {
    sourceFile: base.sourceFile,
    discrepancyNote: base.discrepancyNote,
    counts: {
      factors: nextFactors.length,
      characteristics: nextCharacteristics.length,
      aspects: orderedAspects.length,
      activeAspects,
      customAspects,
      recommendations: base.recommendations.length,
      areas: base.areas.length,
      aspectLeadMarkers: leadMarkers,
      aspectSupportMarkers: supportMarkers,
      inventedRecords: base.counts.inventedRecords,
    },
    areas: base.areas.map(a => ({ ...a })),
    factors: nextFactors,
    characteristics: nextCharacteristics,
    aspects: orderedAspects,
    recommendations: base.recommendations.map(r => ({
      ...r,
      factorCodes: [...(r.factorCodes || [])],
      factorNumbers: [...(r.factorNumbers || [])],
      areaRoles: { ...(r.areaRoles || {}) },
      leadAreas: [...(r.leadAreas || [])],
      supportAreas: [...(r.supportAreas || [])],
      aspectNumbers: [...(r.aspectNumbers || [])],
    })),
  };
}

function siac43ComputeModelReconciliation_(state, options) {
  const model = state && state.model43 ? state.model43 : null;
  if (!model) return { count: 0, items: [] };

  const baseCatalog = (options && options.baseCatalog) ? options.baseCatalog : siacCatalog_();
  const baseMatrix = (options && options.baseMatrix) ? options.baseMatrix : siac43MatrixData_();

  const macroById = new Map();
  for (const template of baseCatalog) {
    const nodesMap = new Map();
    for (const n of template.nodes) nodesMap.set(n.id, n);
    macroById.set(template.id, nodesMap);
  }
  const matrixByCode = new Map();
  for (const asp of baseMatrix.aspects) matrixByCode.set(asp.code, asp);

  const items = [];

  for (const ov of model.macro.overrides.values()) {
    const baseNode = macroById.get(ov.macrostructureId)?.get(ov.nodeId) || null;
    const currentBaseDigest = baseNode ? siac43MacroNodeDigest_(baseNode) : 'MISSING';
    if (ov.baseItemDigest && ov.baseItemDigest !== currentBaseDigest) {
      items.push({
        id: `macro:${ov.macrostructureId}:${ov.nodeId}`,
        targetLayer: 'macro',
        macrostructureId: ov.macrostructureId,
        targetId: ov.nodeId,
        title: ov.title !== undefined ? ov.title : (baseNode ? baseNode.title : ov.nodeId),
        recordedBaseDigest: ov.baseItemDigest,
        currentBaseDigest,
        adminValues: {
          title: ov.title !== undefined ? ov.title : (baseNode ? baseNode.title : ''),
          guidance: ov.guidance !== undefined ? ov.guidance : (baseNode && baseNode.guidance ? baseNode.guidance : ''),
          defaultAreaIds: ov.defaultAreaIds ? [...ov.defaultAreaIds] : [],
          defaultAssigneeKeys: ov.defaultAssigneeKeys ? [...ov.defaultAssigneeKeys] : [],
          active: ov.active !== undefined ? ov.active : true,
        },
        officialValues: baseNode ? {
          title: baseNode.title,
          guidance: baseNode.guidance || '',
          active: true,
        } : null,
      });
    }
  }

  for (const ov of model.matrix.overrides.values()) {
    const baseAsp = matrixByCode.get(ov.code) || null;
    const currentBaseDigest = baseAsp ? siac43MatrixAspectDigest_(baseAsp) : 'MISSING';
    if (ov.baseItemDigest && ov.baseItemDigest !== currentBaseDigest) {
      items.push({
        id: `matrix:${ov.code}`,
        targetLayer: 'matrix',
        targetId: ov.code,
        code: ov.code,
        recordedBaseDigest: ov.baseItemDigest,
        currentBaseDigest,
        adminValues: {
          text: ov.text !== undefined ? ov.text : (baseAsp ? baseAsp.text : ''),
          leadAreas: ov.leadAreas !== undefined ? [...ov.leadAreas] : (baseAsp ? [...baseAsp.leadAreas] : []),
          supportAreas: ov.supportAreas !== undefined ? [...ov.supportAreas] : (baseAsp ? [...baseAsp.supportAreas] : []),
          recommendationIds: ov.recommendationIds !== undefined
            ? [...ov.recommendationIds]
            : (baseAsp ? [...baseAsp.recommendationIds] : []),
          suggestedAssignees: ov.suggestedAssignees ? [...ov.suggestedAssignees] : [],
          active: ov.active !== undefined ? ov.active : true,
        },
        officialValues: baseAsp ? {
          text: baseAsp.text,
          leadAreas: [...(baseAsp.leadAreas || [])],
          supportAreas: [...(baseAsp.supportAreas || [])],
          recommendationIds: [...(baseAsp.recommendationIds || [])],
          active: true,
        } : null,
      });
    }
  }

  return { count: items.length, items };
}

function siac43ValidateAreaArray_(raw, fieldLabel, isGateway = true) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 21) siacInput_(fieldLabel);
  const validAreas = isGateway ? siac43AreaSet_() : null;
  const seen = new Set();
  const out = [];
  for (const code of raw) {
    if (typeof code !== 'string' || !code || code.length > 24 || /[\r\n\0]/.test(code) ||
        (validAreas && !validAreas.has(code))) {
      siacInput_(fieldLabel);
    }
    if (seen.has(code)) siacInput_(fieldLabel);
    seen.add(code);
    out.push(code);
  }
  return out;
}

function siac43ValidateRecIds_(raw, isGateway = true) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 10) siacInput_('las recomendaciones');
  const validRecs = isGateway ? new Set(siac43MatrixData_().recommendations.map(r => r.id)) : null;
  const seen = new Set();
  const out = [];
  for (const recId of raw) {
    if (typeof recId !== 'string' || !recId || recId.length > 40 || /[\r\n\0]/.test(recId) ||
        (validRecs && !validRecs.has(recId)) || seen.has(recId)) {
      siacInput_('las recomendaciones');
    }
    seen.add(recId);
    out.push(recId);
  }
  return out;
}

function siac43ValidateStoredDigest_(rawDigest) {
  if (rawDigest === null) return null;
  if (typeof rawDigest !== 'string' || rawDigest.length > 128 || /[\r\n\0]/.test(rawDigest)) {
    siacInput_('el digest base');
  }
  return rawDigest;
}

function siac43ResolveUserKeys_(rawKeys, registry, fieldLabel) {
  if (rawKeys === undefined) return [];
  if (!Array.isArray(rawKeys) || rawKeys.length > 32) siacInput_(fieldLabel);
  const seen = new Set();
  const out = [];
  for (const item of rawKeys) {
    if (typeof item !== 'string' || !item.trim()) siacInput_(fieldLabel);
    const trimmed = item.trim();
    let resolved = null;
    if (registry) {
      if (siacGmailValue32_(trimmed)) {
        const p = registry.principals.get(trimmed);
        if (!p || p.status === 'revoked') siacFail_('FORBIDDEN', 'El usuario seleccionado no está habilitado.');
        resolved = p.journalActorKey;
      } else {
        const emailLower = siacEmail_(trimmed);
        if (!emailLower) siacInput_(fieldLabel);
        for (const p of registry.principals.values()) {
          if (p.journalActorKey === emailLower || p.email === emailLower) {
            if (p.status === 'revoked') siacFail_('FORBIDDEN', 'El usuario seleccionado no está habilitado.');
            resolved = p.journalActorKey;
            break;
          }
        }
        if (!resolved) siacInput_(fieldLabel);
      }
    } else {
      resolved = siacEmail_(trimmed);
      if (!resolved || resolved !== trimmed) siacInput_(fieldLabel);
    }
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  }
  return out;
}

function siac43ValidateModelMutationCommand_(state, rawCommand, registry, isGateway = false) {
  const gateway = Boolean(isGateway);
  if (!siacObject_(rawCommand) || !siacOwn_(rawCommand, 'operationId') ||
      !siacOwn_(rawCommand, 'expectedModelRevision') || !siacOwn_(rawCommand, 'targetLayer') ||
      !siacOwn_(rawCommand, 'mutationAction')) {
    siacInput_('la mutación del modelo');
  }
  const operationId = siacWorkflowUuid_(rawCommand.operationId, 'la operación');
  const expectedModelRevision = siacWorkflowRevision_(rawCommand.expectedModelRevision);
  const { targetLayer, mutationAction } = rawCommand;
  if (!['macro', 'matrix'].includes(targetLayer) || !SIAC43_MODEL_MUTATIONS_.has(mutationAction)) {
    siacInput_('la acción del modelo');
  }
  if (targetLayer === 'macro' && !mutationAction.startsWith('macro')) siacInput_('la acción de macroestructura');
  if (targetLayer === 'matrix' && !mutationAction.startsWith('matrix')) siacInput_('la acción de matriz');

  const spec = SIAC43_MODEL_MUTATION_FIELDS_.get(mutationAction);
  const allowed = ['operationId', 'expectedModelRevision', 'targetLayer', 'mutationAction', ...spec.required, ...spec.optional];
  if (!gateway && (mutationAction === 'macroAspectUpdate' || mutationAction === 'macroAspectToggle' ||
      mutationAction === 'matrixAspectUpdate' || mutationAction === 'matrixAspectToggle')) {
    allowed.push('baseItemDigest');
  }
  if (!siacHasOnlyFields_(rawCommand, allowed)) siacInput_('los campos de la mutación');
  if (spec.required.some(k => !siacOwn_(rawCommand, k) || rawCommand[k] === undefined)) {
    siacInput_('los campos obligatorios de la mutación');
  }

  const model = siac43EnsureModelState_(state);
  const baseCommand = {
    operationId,
    expectedModelRevision,
    targetLayer,
    mutationAction,
  };

  if (targetLayer === 'macro') {
    const macrostructureId = siacLabel_(rawCommand.macrostructureId, 'la macroestructura', 80);
    const effCatalog = siac43EffectiveCatalog_(state, { includeInactive: true, includeAdminMeta: true });
    const template = effCatalog.find(t => t.id === macrostructureId) || null;
    if (gateway && !template) siacNotFound_();
    const baseTemplate = siacCatalog_().find(t => t.id === macrostructureId) || null;
    const baseNodeMap = baseTemplate ? new Map(baseTemplate.nodes.map(n => [n.id, n])) : new Map();
    const effNodeMap = template ? new Map(template.nodes.map(n => [n.id, n])) : new Map();

    if (mutationAction === 'macroAspectCreate') {
      const parentId = siacLabel_(rawCommand.parentId, 'el nodo padre', 100);
      if (gateway) {
        const parentNode = effNodeMap.get(parentId);
        if (!parentNode || parentNode.kind === 'aspect') siacNotFound_();
      }
      const title = siacLabel_(rawCommand.title, 'el título del aspecto', 200);
      const normKey = siac43NormalizeAspectKey_(title);
      if (!normKey) siacInput_('el título del aspecto');
      if (gateway) {
        const siblings = template.nodes.filter(n => n.parentId === parentId && n.kind === 'aspect');
        if (siblings.some(s => siac43NormalizeAspectKey_(s.title) === normKey)) {
          siacFail_('CONFLICT', 'Ya existe un aspecto equivalente en esta característica o criterio.');
        }
      }
      const rawGuidance = rawCommand.guidance === undefined || rawCommand.guidance === null ? '' : rawCommand.guidance;
      if (!siacPlainText_(rawGuidance, 2000)) siacInput_('la orientación');
      const guidance = rawGuidance.trim();
      const defaultAreaIds = siac43ValidateAreaArray_(rawCommand.defaultAreaIds, 'las áreas sugeridas', gateway);
      const defaultAssigneeKeys = siac43ResolveUserKeys_(rawCommand.defaultAssigneeKeys, registry, 'los responsables sugeridos');
      return {
        ...baseCommand,
        macrostructureId,
        parentId,
        title,
        guidance,
        defaultAreaIds,
        defaultAssigneeKeys,
      };
    }

    if (mutationAction === 'macroAspectUpdate') {
      const nodeId = siacLabel_(rawCommand.nodeId, 'el identificador del aspecto', 120);
      const existing = effNodeMap.get(nodeId) || null;
      if (gateway && (!existing || existing.kind !== 'aspect')) siacNotFound_();
      const out = { ...baseCommand, macrostructureId, nodeId };
      let hasChange = false;
      if (siacOwn_(rawCommand, 'title') && rawCommand.title !== undefined) {
        const title = siacLabel_(rawCommand.title, 'el título del aspecto', 200);
        const normKey = siac43NormalizeAspectKey_(title);
        if (!normKey) siacInput_('el título del aspecto');
        if (gateway) {
          const siblings = template.nodes.filter(n => n.parentId === existing.parentId && n.kind === 'aspect' && n.id !== nodeId);
          if (siblings.some(s => siac43NormalizeAspectKey_(s.title) === normKey)) {
            siacFail_('CONFLICT', 'Ya existe otro aspecto equivalente en esta característica o criterio.');
          }
        }
        out.title = title;
        hasChange = true;
      }
      if (siacOwn_(rawCommand, 'guidance') && rawCommand.guidance !== undefined) {
        if (!siacPlainText_(rawCommand.guidance, 2000)) siacInput_('la orientación');
        out.guidance = rawCommand.guidance.trim();
        hasChange = true;
      }
      if (siacOwn_(rawCommand, 'defaultAreaIds') && rawCommand.defaultAreaIds !== undefined) {
        out.defaultAreaIds = siac43ValidateAreaArray_(rawCommand.defaultAreaIds, 'las áreas sugeridas', gateway);
        hasChange = true;
      }
      if (siacOwn_(rawCommand, 'defaultAssigneeKeys') && rawCommand.defaultAssigneeKeys !== undefined) {
        out.defaultAssigneeKeys = siac43ResolveUserKeys_(rawCommand.defaultAssigneeKeys, registry, 'los responsables sugeridos');
        hasChange = true;
      }
      if (!hasChange) siacInput_('los campos a actualizar');
      if (gateway) {
        if (existing.origin === 'official') {
          const prevOv = model.macro.overrides.get(siac43MacroKey_(macrostructureId, nodeId));
          out.baseItemDigest = prevOv && prevOv.baseItemDigest
            ? prevOv.baseItemDigest
            : siac43MacroNodeDigest_(baseNodeMap.get(nodeId));
        }
      } else if (siacOwn_(rawCommand, 'baseItemDigest') && rawCommand.baseItemDigest !== undefined) {
        out.baseItemDigest = siac43ValidateStoredDigest_(rawCommand.baseItemDigest);
      }
      return out;
    }

    if (mutationAction === 'macroAspectReorder') {
      const parentId = siacLabel_(rawCommand.parentId, 'el nodo padre', 100);
      const rawIds = rawCommand.orderedNodeIds;
      if (gateway) {
        const parentNode = effNodeMap.get(parentId);
        if (!parentNode || parentNode.kind === 'aspect') siacNotFound_();
        const siblings = template.nodes.filter(n => n.parentId === parentId && n.kind === 'aspect');
        const expectedSet = new Set(siblings.map(s => s.id));
        if (!Array.isArray(rawIds) || rawIds.length !== expectedSet.size) {
          siacInput_('el orden de aspectos');
        }
        const seen = new Set();
        for (const id of rawIds) {
          if (typeof id !== 'string' || !expectedSet.has(id) || seen.has(id)) {
            siacInput_('el orden de aspectos');
          }
          seen.add(id);
        }
      } else {
        if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 500) {
          siacInput_('el orden de aspectos');
        }
        const seen = new Set();
        for (const id of rawIds) {
          if (typeof id !== 'string' || !id.trim() || id.length > 120 || /[\r\n\0]/.test(id) || seen.has(id)) {
            siacInput_('el orden de aspectos');
          }
          seen.add(id);
        }
      }
      return {
        ...baseCommand,
        macrostructureId,
        parentId,
        orderedNodeIds: [...rawIds],
      };
    }

    if (mutationAction === 'macroAspectToggle') {
      const nodeId = siacLabel_(rawCommand.nodeId, 'el identificador del aspecto', 120);
      const existing = effNodeMap.get(nodeId) || null;
      if (gateway && (!existing || existing.kind !== 'aspect')) siacNotFound_();
      if (typeof rawCommand.active !== 'boolean') siacInput_('el estado activo');
      const out = {
        ...baseCommand,
        macrostructureId,
        nodeId,
        active: rawCommand.active,
      };
      if (gateway) {
        if (existing.origin === 'official') {
          const prevOv = model.macro.overrides.get(siac43MacroKey_(macrostructureId, nodeId));
          out.baseItemDigest = prevOv && prevOv.baseItemDigest
            ? prevOv.baseItemDigest
            : siac43MacroNodeDigest_(baseNodeMap.get(nodeId));
        }
      } else if (siacOwn_(rawCommand, 'baseItemDigest') && rawCommand.baseItemDigest !== undefined) {
        out.baseItemDigest = siac43ValidateStoredDigest_(rawCommand.baseItemDigest);
      }
      return out;
    }
  }

  // Matrix mutations
  const effMatrix = siac43EffectiveMatrix_(state, { includeInactive: true });
  const baseMatrix = siac43MatrixData_();
  const baseAspMap = new Map(baseMatrix.aspects.map(a => [a.code, a]));
  const effAspMap = new Map(effMatrix.aspects.map(a => [a.code, a]));
  const charMap = new Map(effMatrix.characteristics.map(c => [c.code, c]));

  if (mutationAction === 'matrixAspectCreate') {
    const characteristicCode = siacLabel_(rawCommand.characteristicCode, 'la característica', 40);
    if (gateway) {
      if (!charMap.has(characteristicCode)) siacNotFound_();
      if (effMatrix.aspects.length >= SIAC43_MAX_MATRIX_ASPECTS_) {
        siacFail_('LIMIT_REACHED', 'Se alcanzó el límite máximo de aspectos en la Matriz.');
      }
      const charAspects = effMatrix.aspects.filter(a => a.characteristicCode === characteristicCode);
      if (charAspects.length >= SIAC43_MAX_ASPECTS_PER_CHAR_) {
        siacFail_('LIMIT_REACHED', 'Se alcanzó el límite máximo de aspectos en esta característica.');
      }
    }
    if (!siacPlainText_(rawCommand.text, 2000) || !rawCommand.text.trim()) {
      siacInput_('el texto del aspecto');
    }
    const text = rawCommand.text.trim();
    const normKey = siac43NormalizeAspectKey_(text);
    if (!normKey) siacInput_('el texto del aspecto');
    if (gateway) {
      const charAspects = effMatrix.aspects.filter(a => a.characteristicCode === characteristicCode);
      if (charAspects.some(a => siac43NormalizeAspectKey_(a.text) === normKey)) {
        siacFail_('CONFLICT', 'Ya existe un aspecto equivalente en esta característica.');
      }
    }
    const leadAreas = siac43ValidateAreaArray_(rawCommand.leadAreas, 'las áreas líderes', gateway);
    const supportAreas = siac43ValidateAreaArray_(rawCommand.supportAreas, 'las áreas de apoyo', gateway);
    const leadSet = new Set(leadAreas);
    if (supportAreas.some(a => leadSet.has(a))) {
      siacFail_('CONFLICT', 'Un área no puede ser líder y de apoyo simultáneamente.');
    }
    const recommendationIds = siac43ValidateRecIds_(rawCommand.recommendationIds, gateway);
    const suggestedAssignees = siac43ResolveUserKeys_(rawCommand.suggestedAssignees, registry, 'los responsables sugeridos');
    return {
      ...baseCommand,
      characteristicCode,
      text,
      leadAreas,
      supportAreas,
      recommendationIds,
      suggestedAssignees,
    };
  }

  if (mutationAction === 'matrixAspectUpdate') {
    const aspectCode = siacLabel_(rawCommand.aspectCode, 'el código del aspecto', 40);
    const existing = effAspMap.get(aspectCode) || null;
    if (gateway && !existing) siacNotFound_();
    const out = { ...baseCommand, aspectCode };
    let hasChange = false;

    if (siacOwn_(rawCommand, 'text') && rawCommand.text !== undefined) {
      if (!siacPlainText_(rawCommand.text, 2000) || !rawCommand.text.trim()) {
        siacInput_('el texto del aspecto');
      }
      const text = rawCommand.text.trim();
      const normKey = siac43NormalizeAspectKey_(text);
      if (!normKey) siacInput_('el texto del aspecto');
      if (gateway) {
        const siblings = effMatrix.aspects.filter(a => a.characteristicCode === existing.characteristicCode && a.code !== aspectCode);
        if (siblings.some(s => siac43NormalizeAspectKey_(s.text) === normKey)) {
          siacFail_('CONFLICT', 'Ya existe otro aspecto equivalente en esta característica.');
        }
      }
      out.text = text;
      hasChange = true;
    }

    const hasLead = siacOwn_(rawCommand, 'leadAreas') && rawCommand.leadAreas !== undefined;
    const hasSupport = siacOwn_(rawCommand, 'supportAreas') && rawCommand.supportAreas !== undefined;
    const nextLead = hasLead
      ? siac43ValidateAreaArray_(rawCommand.leadAreas, 'las áreas líderes', gateway)
      : (existing ? existing.leadAreas : []);
    const nextSupport = hasSupport
      ? siac43ValidateAreaArray_(rawCommand.supportAreas, 'las áreas de apoyo', gateway)
      : (existing ? existing.supportAreas : []);
    if (hasLead) {
      out.leadAreas = nextLead;
      hasChange = true;
    }
    if (hasSupport) {
      out.supportAreas = nextSupport;
      hasChange = true;
    }
    if (gateway || (hasLead && hasSupport)) {
      const nextLeadSet = new Set(nextLead);
      if (nextSupport.some(a => nextLeadSet.has(a))) {
        siacFail_('CONFLICT', 'Un área no puede ser líder y de apoyo simultáneamente.');
      }
    }
    if (siacOwn_(rawCommand, 'recommendationIds') && rawCommand.recommendationIds !== undefined) {
      out.recommendationIds = siac43ValidateRecIds_(rawCommand.recommendationIds, gateway);
      hasChange = true;
    }
    if (siacOwn_(rawCommand, 'suggestedAssignees') && rawCommand.suggestedAssignees !== undefined) {
      out.suggestedAssignees = siac43ResolveUserKeys_(rawCommand.suggestedAssignees, registry, 'los responsables sugeridos');
      hasChange = true;
    }
    if (!hasChange) siacInput_('los campos a actualizar');
    if (gateway) {
      if (existing.origin === 'official') {
        const prevOv = model.matrix.overrides.get(aspectCode);
        out.baseItemDigest = prevOv && prevOv.baseItemDigest
          ? prevOv.baseItemDigest
          : siac43MatrixAspectDigest_(baseAspMap.get(aspectCode));
      }
    } else if (siacOwn_(rawCommand, 'baseItemDigest') && rawCommand.baseItemDigest !== undefined) {
      out.baseItemDigest = siac43ValidateStoredDigest_(rawCommand.baseItemDigest);
    }
    return out;
  }

  if (mutationAction === 'matrixAspectReorder') {
    const characteristicCode = siacLabel_(rawCommand.characteristicCode, 'la característica', 40);
    const rawCodes = rawCommand.orderedAspectCodes;
    if (gateway) {
      if (!charMap.has(characteristicCode)) siacNotFound_();
      const charAspects = effMatrix.aspects.filter(a => a.characteristicCode === characteristicCode);
      const expectedSet = new Set(charAspects.map(a => a.code));
      if (!Array.isArray(rawCodes) || rawCodes.length !== expectedSet.size) {
        siacInput_('el orden de aspectos');
      }
      const seen = new Set();
      for (const code of rawCodes) {
        if (typeof code !== 'string' || !expectedSet.has(code) || seen.has(code)) {
          siacInput_('el orden de aspectos');
        }
        seen.add(code);
      }
    } else {
      if (!Array.isArray(rawCodes) || rawCodes.length === 0 || rawCodes.length > 500) {
        siacInput_('el orden de aspectos');
      }
      const seen = new Set();
      for (const code of rawCodes) {
        if (typeof code !== 'string' || !code.trim() || code.length > 40 || /[\r\n\0]/.test(code) || seen.has(code)) {
          siacInput_('el orden de aspectos');
        }
        seen.add(code);
      }
    }
    return {
      ...baseCommand,
      characteristicCode,
      orderedAspectCodes: [...rawCodes],
    };
  }

  if (mutationAction === 'matrixAspectToggle') {
    const aspectCode = siacLabel_(rawCommand.aspectCode, 'el código del aspecto', 40);
    const existing = effAspMap.get(aspectCode) || null;
    if (gateway && !existing) siacNotFound_();
    if (typeof rawCommand.active !== 'boolean') siacInput_('el estado activo');
    const out = {
      ...baseCommand,
      aspectCode,
      active: rawCommand.active,
    };
    if (gateway) {
      if (existing.origin === 'official') {
        const prevOv = model.matrix.overrides.get(aspectCode);
        out.baseItemDigest = prevOv && prevOv.baseItemDigest
          ? prevOv.baseItemDigest
          : siac43MatrixAspectDigest_(baseAspMap.get(aspectCode));
      }
    } else if (siacOwn_(rawCommand, 'baseItemDigest') && rawCommand.baseItemDigest !== undefined) {
      out.baseItemDigest = siac43ValidateStoredDigest_(rawCommand.baseItemDigest);
    }
    return out;
  }

  if (mutationAction === 'matrixAspectDeleteCustom') {
    const aspectCode = siacLabel_(rawCommand.aspectCode, 'el código del aspecto', 40);
    const existing = effAspMap.get(aspectCode) || null;
    if (gateway) {
      if (!existing) siacNotFound_();
      if (existing.origin === 'official') {
        siacFail_('FORBIDDEN', 'Los 61 aspectos oficiales de la Matriz Acuerdo 01 no pueden eliminarse.');
      }
      const usageCount = existing.usageCount ?? 0;
      if (usageCount > 0) {
        siacFail_('CONFLICT', 'El aspecto personalizado tiene asignaciones o sincronizaciones vinculadas y solo puede desactivarse.');
      }
    }
    return {
      ...baseCommand,
      aspectCode,
    };
  }

  siacInput_('la mutación del modelo');
}

function siac43ValidateReconcileCommand_(state, rawCommand, registry, isGateway) {
  const gateway = Boolean(isGateway);
  const allowed = ['operationId', 'expectedModelRevision', 'targetLayer', 'targetId', 'macrostructureId', 'decision', 'merged'];
  if (!gateway) allowed.push('resolvedBaseDigest');
  if (!siacObject_(rawCommand) || !siacHasOnlyFields_(rawCommand, allowed) ||
      !siacOwn_(rawCommand, 'operationId') || !siacOwn_(rawCommand, 'expectedModelRevision') ||
      !siacOwn_(rawCommand, 'targetLayer') || !siacOwn_(rawCommand, 'targetId') || !siacOwn_(rawCommand, 'decision')) {
    siacInput_('la conciliación del modelo');
  }
  const operationId = siacWorkflowUuid_(rawCommand.operationId, 'la operación');
  const expectedModelRevision = siacWorkflowRevision_(rawCommand.expectedModelRevision);
  const { targetLayer, decision } = rawCommand;
  if (!['macro', 'matrix'].includes(targetLayer) || !SIAC43_MODEL_RECONCILE_DECISIONS_.has(decision)) {
    siacInput_('la decisión de conciliación');
  }
  const targetId = siacLabel_(rawCommand.targetId, 'el identificador del elemento', 120);
  const model = siac43EnsureModelState_(state);

  let macrostructureId;
  let currentBaseDigest;
  let prevOverride = null;
  if (targetLayer === 'macro') {
    macrostructureId = siacLabel_(rawCommand.macrostructureId, 'la macroestructura', 80);
    const ov = model.macro.overrides.get(siac43MacroKey_(macrostructureId, targetId));
    if (!ov) siacNotFound_();
    prevOverride = ov;
    const baseTemplate = siacCatalog_().find(t => t.id === macrostructureId);
    const baseNode = baseTemplate ? baseTemplate.nodes.find(n => n.id === targetId) : null;
    currentBaseDigest = gateway
      ? (baseNode ? siac43MacroNodeDigest_(baseNode) : 'MISSING')
      : rawCommand.resolvedBaseDigest;
    if (typeof currentBaseDigest !== 'string' || !currentBaseDigest || currentBaseDigest.length > 128) {
      siacInput_('el digest base');
    }
    if (gateway && ov.baseItemDigest === currentBaseDigest) {
      siacFail_('INVALID_STATE', 'El elemento no tiene divergencias pendientes de conciliación.');
    }
  } else {
    const ov = model.matrix.overrides.get(targetId);
    if (!ov) siacNotFound_();
    prevOverride = ov;
    const baseAsp = siac43MatrixData_().aspects.find(a => a.code === targetId);
    currentBaseDigest = gateway
      ? (baseAsp ? siac43MatrixAspectDigest_(baseAsp) : 'MISSING')
      : rawCommand.resolvedBaseDigest;
    if (typeof currentBaseDigest !== 'string' || !currentBaseDigest || currentBaseDigest.length > 128) {
      siacInput_('el digest base');
    }
    if (gateway && ov.baseItemDigest === currentBaseDigest) {
      siacFail_('INVALID_STATE', 'El aspecto no tiene divergencias pendientes de conciliación.');
    }
  }

  let merged;
  if (decision === 'merge') {
    if (!siacObject_(rawCommand.merged)) siacInput_('los datos combinados');
    merged = {};
    if (targetLayer === 'macro') {
      const mAllowed = ['title', 'guidance', 'defaultAreaIds', 'defaultAssigneeKeys', 'active'];
      if (!siacHasOnlyFields_(rawCommand.merged, mAllowed)) siacInput_('los datos combinados');
      if (siacOwn_(rawCommand.merged, 'title') && rawCommand.merged.title !== undefined) {
        merged.title = siacLabel_(rawCommand.merged.title, 'el título del aspecto', 200);
        const normKey = siac43NormalizeAspectKey_(merged.title);
        if (!normKey) siacInput_('el título del aspecto');
        if (gateway) {
          const effTemplate = siac43EffectiveCatalog_(state, { includeInactive: true }).find(t => t.id === macrostructureId);
          const targetNode = effTemplate ? effTemplate.nodes.find(n => n.id === targetId) : null;
          if (effTemplate && targetNode && effTemplate.nodes.some(n => n.parentId === targetNode.parentId &&
              n.kind === 'aspect' && n.id !== targetId && siac43NormalizeAspectKey_(n.title) === normKey)) {
            siacFail_('CONFLICT', 'Ya existe otro aspecto equivalente en esta característica.');
          }
        }
      }
      if (siacOwn_(rawCommand.merged, 'guidance') && rawCommand.merged.guidance !== undefined) {
        if (!siacPlainText_(rawCommand.merged.guidance, 2000)) siacInput_('la orientación');
        merged.guidance = rawCommand.merged.guidance.trim();
      }
      if (siacOwn_(rawCommand.merged, 'defaultAreaIds') && rawCommand.merged.defaultAreaIds !== undefined) {
        merged.defaultAreaIds = siac43ValidateAreaArray_(rawCommand.merged.defaultAreaIds, 'las áreas sugeridas', gateway);
      }
      if (siacOwn_(rawCommand.merged, 'defaultAssigneeKeys') && rawCommand.merged.defaultAssigneeKeys !== undefined) {
        merged.defaultAssigneeKeys = siac43ResolveUserKeys_(rawCommand.merged.defaultAssigneeKeys, registry, 'los responsables sugeridos');
      }
      if (siacOwn_(rawCommand.merged, 'active') && rawCommand.merged.active !== undefined) {
        if (typeof rawCommand.merged.active !== 'boolean') siacInput_('el estado activo');
        merged.active = rawCommand.merged.active;
      }
    } else {
      const mAllowed = ['text', 'leadAreas', 'supportAreas', 'recommendationIds', 'suggestedAssignees', 'active'];
      if (!siacHasOnlyFields_(rawCommand.merged, mAllowed)) siacInput_('los datos combinados');
      const effMatrix = siac43EffectiveMatrix_(state, { includeInactive: true });
      const targetAsp = effMatrix.aspects.find(a => a.code === targetId) || null;
      if (siacOwn_(rawCommand.merged, 'text') && rawCommand.merged.text !== undefined) {
        if (!siacPlainText_(rawCommand.merged.text, 2000) || !rawCommand.merged.text.trim()) {
          siacInput_('el texto del aspecto');
        }
        merged.text = rawCommand.merged.text.trim();
        const normKey = siac43NormalizeAspectKey_(merged.text);
        if (!normKey) siacInput_('el texto del aspecto');
        if (gateway && targetAsp && effMatrix.aspects.some(a => a.characteristicCode === targetAsp.characteristicCode &&
            a.code !== targetId && siac43NormalizeAspectKey_(a.text) === normKey)) {
          siacFail_('CONFLICT', 'Ya existe otro aspecto equivalente en esta característica.');
        }
      }
      const hasLead = siacOwn_(rawCommand.merged, 'leadAreas') && rawCommand.merged.leadAreas !== undefined;
      const hasSupport = siacOwn_(rawCommand.merged, 'supportAreas') && rawCommand.merged.supportAreas !== undefined;
      const nextLead = hasLead
        ? siac43ValidateAreaArray_(rawCommand.merged.leadAreas, 'las áreas líderes', gateway)
        : (targetAsp ? targetAsp.leadAreas : (prevOverride.leadAreas || []));
      const nextSupport = hasSupport
        ? siac43ValidateAreaArray_(rawCommand.merged.supportAreas, 'las áreas de apoyo', gateway)
        : (targetAsp ? targetAsp.supportAreas : (prevOverride.supportAreas || []));
      if (hasLead) merged.leadAreas = nextLead;
      if (hasSupport) merged.supportAreas = nextSupport;
      if (gateway || (hasLead && hasSupport)) {
        const nextLeadSet = new Set(nextLead);
        if (nextSupport.some(a => nextLeadSet.has(a))) {
          siacFail_('CONFLICT', 'Un área no puede ser líder y de apoyo simultáneamente.');
        }
      }
      if (siacOwn_(rawCommand.merged, 'recommendationIds') && rawCommand.merged.recommendationIds !== undefined) {
        merged.recommendationIds = siac43ValidateRecIds_(rawCommand.merged.recommendationIds, gateway);
      }
      if (siacOwn_(rawCommand.merged, 'suggestedAssignees') && rawCommand.merged.suggestedAssignees !== undefined) {
        merged.suggestedAssignees = siac43ResolveUserKeys_(rawCommand.merged.suggestedAssignees, registry, 'los responsables sugeridos');
      }
      if (siacOwn_(rawCommand.merged, 'active') && rawCommand.merged.active !== undefined) {
        if (typeof rawCommand.merged.active !== 'boolean') siacInput_('el estado activo');
        merged.active = rawCommand.merged.active;
      }
    }
    if (!Object.keys(merged).length) siacInput_('los datos combinados');
  }

  return {
    operationId,
    expectedModelRevision,
    targetLayer,
    ...(macrostructureId === undefined ? {} : { macrostructureId }),
    targetId,
    decision,
    ...(merged === undefined ? {} : { merged }),
    resolvedBaseDigest: currentBaseDigest,
  };
}

function siac43NormalizePropagateIntent_(rawCommand) {
  if (!siacObject_(rawCommand) || !siacHasOnlyFields_(rawCommand, ['operationId', 'expectedModelRevision', 'macrostructureId', 'reportIds']) ||
      !siacOwn_(rawCommand, 'operationId') || !siacOwn_(rawCommand, 'expectedModelRevision') ||
      !siacOwn_(rawCommand, 'macrostructureId')) {
    siacInput_('la propagación a borradores');
  }
  const operationId = siacWorkflowUuid_(rawCommand.operationId, 'la operación');
  const expectedModelRevision = siacWorkflowRevision_(rawCommand.expectedModelRevision);
  const macrostructureId = siacLabel_(rawCommand.macrostructureId, 'la macroestructura', 80);

  const intent = { operationId, expectedModelRevision, macrostructureId };
  if (rawCommand.reportIds === undefined) return intent;
  if (!Array.isArray(rawCommand.reportIds) || rawCommand.reportIds.length > 200) siacInput_('los informes');
  const seen = new Set();
  const reportIds = [];
  for (const rid of rawCommand.reportIds) {
    const rLabel = siacLabel_(rid, 'el informe', 120);
    if (seen.has(rLabel)) siacInput_('los informes duplicados');
    seen.add(rLabel);
    reportIds.push(rLabel);
  }
  return { ...intent, reportIds };
}

function siac43SealPropagateCommand_(state, intent, isGateway) {
  if (intent.reportIds !== undefined) return intent;
  const reportIds = [];
  for (const entry of state.reports.values()) {
    if (entry.report.macrostructureId !== intent.macrostructureId) continue;
    if (isGateway && entry.report.archived === true) continue;
    const current = entry.workflow ? siacWorkflowCurrent_(entry.workflow) : null;
    if (!current || siacWorkflowEditable_(current)) reportIds.push(entry.report.id);
  }
  return { ...intent, reportIds };
}

function siac43ValidatePropagateTargets_(state, command, isGateway) {
  const { macrostructureId, reportIds } = command;
  if (isGateway && !siacCatalog_().some(t => t.id === macrostructureId)) siacNotFound_();
  for (const reportId of reportIds) {
    const entry = state.reports.get(reportId);
    if (!entry || entry.report.macrostructureId !== macrostructureId) siacNotFound_();
    if (isGateway && entry.report.archived === true) {
      siacFail_('INVALID_STATE', 'No se puede propagar a informes archivados.');
    }
    const current = entry.workflow ? siacWorkflowCurrent_(entry.workflow) : null;
    if (current && !siacWorkflowEditable_(current)) {
      siacFail_('INVALID_STATE', 'Solo se puede propagar a informes con edición borrador editable.');
    }
  }
}

function siac43ValidatePropagateCommand_(state, rawCommand, isGateway = true) {
  const intent = siac43NormalizePropagateIntent_(rawCommand);
  const command = siac43SealPropagateCommand_(state, intent, isGateway);
  siac43ValidatePropagateTargets_(state, command, isGateway);
  return command;
}

function siac43ProjectModelEvent_(state, event) {
  const { v, id, at, actor, action, data } = event;
  if (v !== 3 || !siacHasOnlyFields_(event, ['v', 'id', 'at', 'actor', 'action', 'data']) ||
      !siacObject_(actor) || !siacHasOnlyFields_(actor, ['email', 'role']) ||
      siacEmail_(actor.email) !== actor.email || actor.role !== 'coordinator' ||
      siacUuid_(id) !== id || typeof at !== 'string' || !Number.isFinite(Date.parse(at)) ||
      new Date(at).toISOString() !== at || !siacObject_(data) || !siacHasOnlyFields_(data, ['command'])) {
    throw new Error('Formato de evento v3 de modelo inválido.');
  }

  const model = siac43EnsureModelState_(state);
  const rawCommand = data.command;
  const opKey = `${actor.email}:${rawCommand?.operationId}`;
  if (model.operations.has(opKey)) throw new Error('Operación de modelo v3 duplicada.');

  if (action === 'siac43ModelMutate') {
    const command = siac43ValidateModelMutationCommand_(state, rawCommand, null, false);
    if (!siacWorkflowEqual_(rawCommand, command)) throw new Error('Mutación de modelo no normalizada.');
    if (command.expectedModelRevision !== model.revision) {
      siacFail_('CONFLICT', 'La revisión del modelo de evaluación cambió; vuelva a cargar.');
    }

    const { targetLayer, mutationAction } = command;
    const nextRevision = model.revision + 1;
    let receiptExtra = {};
    let historyEntry = {
      id,
      revision: nextRevision,
      at,
      actor: actor.email,
      targetLayer,
      action: mutationAction,
      summary: '',
      targetId: '',
    };

    if (targetLayer === 'macro') {
      const mId = command.macrostructureId;
      if (mutationAction === 'macroAspectCreate') {
        const seqKey = siac43MacroKey_(mId, command.parentId);
        const seq = model.macro.nextCustomSeq.get(seqKey) ?? 1;
        const nodeId = `${command.parentId}-aspecto-ext-${seq}`;
        model.macro.nextCustomSeq.set(seqKey, seq + 1);
        const recKey = siac43MacroKey_(mId, nodeId);
        model.macro.customNodes.set(recKey, {
          macrostructureId: mId,
          id: nodeId,
          parentId: command.parentId,
          title: command.title,
          kind: 'aspect',
          guidance: command.guidance,
          defaultAreaIds: [...command.defaultAreaIds],
          defaultAssigneeKeys: [...command.defaultAssigneeKeys],
          active: true,
          createdAt: at,
          createdBy: actor.email,
        });
        receiptExtra = { macrostructureId: mId, parentId: command.parentId, nodeId };
        historyEntry.macrostructureId = mId;
        historyEntry.targetId = nodeId;
        historyEntry.summary = `Aspecto agregado en ${mId}: ${command.title}`;
      } else if (mutationAction === 'macroAspectUpdate') {
        const recKey = siac43MacroKey_(mId, command.nodeId);
        if (model.macro.customNodes.has(recKey)) {
          const prev = model.macro.customNodes.get(recKey);
          model.macro.customNodes.set(recKey, {
            ...prev,
            ...(command.title !== undefined ? { title: command.title } : {}),
            ...(command.guidance !== undefined ? { guidance: command.guidance } : {}),
            ...(command.defaultAreaIds !== undefined ? { defaultAreaIds: [...command.defaultAreaIds] } : {}),
            ...(command.defaultAssigneeKeys !== undefined ? { defaultAssigneeKeys: [...command.defaultAssigneeKeys] } : {}),
          });
        } else {
          const prev = model.macro.overrides.get(recKey) || { macrostructureId: mId, nodeId: command.nodeId };
          model.macro.overrides.set(recKey, {
            ...prev,
            baseItemDigest: command.baseItemDigest,
            ...(command.title !== undefined ? { title: command.title } : {}),
            ...(command.guidance !== undefined ? { guidance: command.guidance } : {}),
            ...(command.defaultAreaIds !== undefined ? { defaultAreaIds: [...command.defaultAreaIds] } : {}),
            ...(command.defaultAssigneeKeys !== undefined ? { defaultAssigneeKeys: [...command.defaultAssigneeKeys] } : {}),
            updatedAt: at,
            updatedBy: actor.email,
          });
        }
        receiptExtra = { macrostructureId: mId, nodeId: command.nodeId };
        historyEntry.macrostructureId = mId;
        historyEntry.targetId = command.nodeId;
        historyEntry.summary = `Aspecto actualizado en ${mId}: ${command.nodeId}`;
      } else if (mutationAction === 'macroAspectReorder') {
        const orderKey = siac43MacroKey_(mId, command.parentId);
        const effCat = siac43EffectiveCatalog_(state, { includeInactive: true });
        const tpl = effCat.find(t => t.id === mId);
        const currentSiblings = tpl
          ? tpl.nodes.filter(n => n.parentId === command.parentId && n.kind === 'aspect').map(n => n.id)
          : [];
        const currentSet = new Set(currentSiblings);
        const seenOrder = new Set();
        const mergedOrder = [];
        for (const nid of command.orderedNodeIds) {
          if (currentSet.has(nid) && !seenOrder.has(nid)) {
            seenOrder.add(nid);
            mergedOrder.push(nid);
          }
        }
        for (const nid of currentSiblings) {
          if (!seenOrder.has(nid)) {
            seenOrder.add(nid);
            mergedOrder.push(nid);
          }
        }
        model.macro.orders.set(orderKey, mergedOrder);
        receiptExtra = { macrostructureId: mId, parentId: command.parentId, orderedNodeIds: [...command.orderedNodeIds] };
        historyEntry.macrostructureId = mId;
        historyEntry.targetId = command.parentId;
        historyEntry.summary = `Orden actualizado en ${mId} (${command.parentId})`;
      } else if (mutationAction === 'macroAspectToggle') {
        const recKey = siac43MacroKey_(mId, command.nodeId);
        if (model.macro.customNodes.has(recKey)) {
          const prev = model.macro.customNodes.get(recKey);
          model.macro.customNodes.set(recKey, { ...prev, active: command.active });
        } else {
          const prev = model.macro.overrides.get(recKey) || { macrostructureId: mId, nodeId: command.nodeId };
          model.macro.overrides.set(recKey, {
            ...prev,
            baseItemDigest: command.baseItemDigest,
            active: command.active,
            updatedAt: at,
            updatedBy: actor.email,
          });
        }
        receiptExtra = { macrostructureId: mId, nodeId: command.nodeId, active: command.active };
        historyEntry.macrostructureId = mId;
        historyEntry.targetId = command.nodeId;
        historyEntry.summary = `${command.active ? 'Aspecto activado' : 'Aspecto desactivado'} en ${mId}: ${command.nodeId}`;
      }
    } else {
      const baseMatrix = siac43MatrixData_();
      const charObj = baseMatrix.characteristics.find(c => c.code === command.characteristicCode) || null;
      const factorObj = charObj ? (baseMatrix.factors.find(f => f.number === charObj.factorNumber) || null) : null;

      if (mutationAction === 'matrixAspectCreate') {
        const seq = model.matrix.nextCustomSeq;
        model.matrix.nextCustomSeq = seq + 1;
        const aspectCode = `ASP-EXT-${String(seq).padStart(3, '0')}`;
        const aspectNumber = 61 + seq;
        model.matrix.customAspects.set(aspectCode, {
          number: aspectNumber,
          code: aspectCode,
          factorNumber: factorObj ? factorObj.number : null,
          factorCode: factorObj ? factorObj.code : '',
          factorName: factorObj ? factorObj.name : '',
          characteristicNumber: charObj ? charObj.number : null,
          characteristicCode: charObj ? charObj.code : command.characteristicCode,
          characteristicName: charObj ? charObj.name : command.characteristicCode,
          text: command.text,
          leadAreas: [...command.leadAreas],
          supportAreas: [...command.supportAreas],
          areaRoles: siac43BuildAreaRoles_(command.leadAreas, command.supportAreas),
          recommendationIds: [...command.recommendationIds],
          recommendationCount: command.recommendationIds.length,
          suggestedAssignees: [...command.suggestedAssignees],
          active: true,
          origin: 'custom',
          createdAt: at,
          createdBy: actor.email,
        });
        receiptExtra = { characteristicCode: command.characteristicCode, aspectCode, number: aspectNumber };
        historyEntry.characteristicCode = command.characteristicCode;
        historyEntry.targetId = aspectCode;
        historyEntry.summary = `Aspecto agregado a Matriz (${command.characteristicCode}): ${aspectCode}`;
      } else if (mutationAction === 'matrixAspectUpdate') {
        const code = command.aspectCode;
        if (model.matrix.customAspects.has(code)) {
          const prev = model.matrix.customAspects.get(code);
          const nextLead = command.leadAreas !== undefined ? [...command.leadAreas] : prev.leadAreas;
          const nextSupport = command.supportAreas !== undefined ? [...command.supportAreas] : prev.supportAreas;
          const nextRecs = command.recommendationIds !== undefined ? [...command.recommendationIds] : prev.recommendationIds;
          model.matrix.customAspects.set(code, {
            ...prev,
            ...(command.text !== undefined ? { text: command.text } : {}),
            leadAreas: nextLead,
            supportAreas: nextSupport,
            areaRoles: siac43BuildAreaRoles_(nextLead, nextSupport),
            recommendationIds: nextRecs,
            recommendationCount: nextRecs.length,
            ...(command.suggestedAssignees !== undefined ? { suggestedAssignees: [...command.suggestedAssignees] } : {}),
          });
        } else {
          const prev = model.matrix.overrides.get(code) || { code };
          model.matrix.overrides.set(code, {
            ...prev,
            baseItemDigest: command.baseItemDigest,
            ...(command.text !== undefined ? { text: command.text } : {}),
            ...(command.leadAreas !== undefined ? { leadAreas: [...command.leadAreas] } : {}),
            ...(command.supportAreas !== undefined ? { supportAreas: [...command.supportAreas] } : {}),
            ...(command.recommendationIds !== undefined ? { recommendationIds: [...command.recommendationIds] } : {}),
            ...(command.suggestedAssignees !== undefined ? { suggestedAssignees: [...command.suggestedAssignees] } : {}),
            updatedAt: at,
            updatedBy: actor.email,
          });
        }
        receiptExtra = { aspectCode: code };
        historyEntry.targetId = code;
        historyEntry.summary = `Aspecto actualizado en Matriz: ${code}`;
      } else if (mutationAction === 'matrixAspectReorder') {
        const effMat = siac43EffectiveMatrix_(state, { includeInactive: true, includeAdminMeta: false });
        const currentSiblings = effMat.aspects
          .filter(a => a.characteristicCode === command.characteristicCode)
          .map(a => a.code);
        const currentSet = new Set(currentSiblings);
        const seenOrder = new Set();
        const mergedOrder = [];
        for (const code of command.orderedAspectCodes) {
          if (currentSet.has(code) && !seenOrder.has(code)) {
            seenOrder.add(code);
            mergedOrder.push(code);
          }
        }
        for (const code of currentSiblings) {
          if (!seenOrder.has(code)) {
            seenOrder.add(code);
            mergedOrder.push(code);
          }
        }
        model.matrix.orders.set(command.characteristicCode, mergedOrder);
        receiptExtra = { characteristicCode: command.characteristicCode, orderedAspectCodes: [...command.orderedAspectCodes] };
        historyEntry.characteristicCode = command.characteristicCode;
        historyEntry.targetId = command.characteristicCode;
        historyEntry.summary = `Orden actualizado en Matriz (${command.characteristicCode})`;
      } else if (mutationAction === 'matrixAspectToggle') {
        const code = command.aspectCode;
        if (model.matrix.customAspects.has(code)) {
          const prev = model.matrix.customAspects.get(code);
          model.matrix.customAspects.set(code, { ...prev, active: command.active });
        } else {
          const prev = model.matrix.overrides.get(code) || { code };
          model.matrix.overrides.set(code, {
            ...prev,
            baseItemDigest: command.baseItemDigest,
            active: command.active,
            updatedAt: at,
            updatedBy: actor.email,
          });
        }
        receiptExtra = { aspectCode: code, active: command.active };
        historyEntry.targetId = code;
        historyEntry.summary = `${command.active ? 'Aspecto activado' : 'Aspecto desactivado'} en Matriz: ${code}`;
      } else if (mutationAction === 'matrixAspectDeleteCustom') {
        const code = command.aspectCode;
        const custom = model.matrix.customAspects.get(code);
        model.matrix.customAspects.delete(code);
        if (custom && model.matrix.orders.has(custom.characteristicCode)) {
          const prevOrder = model.matrix.orders.get(custom.characteristicCode);
          model.matrix.orders.set(custom.characteristicCode, prevOrder.filter(c => c !== code));
        }
        receiptExtra = { aspectCode: code, deleted: true };
        historyEntry.targetId = code;
        historyEntry.summary = `Aspecto personalizado eliminado: ${code}`;
      }
    }

    model.revision = nextRevision;
    model.history.push(historyEntry);
    const receipt = {
      operationId: command.operationId,
      revision: model.revision,
      targetLayer,
      mutationAction,
      replayed: false,
      ...receiptExtra,
    };
    model.operations.set(opKey, { action, command, receipt });
    return receipt;
  }

  if (action === 'siac43ModelReconcile') {
    const command = siac43ValidateReconcileCommand_(state, rawCommand, null, false);
    if (!siacWorkflowEqual_(rawCommand, command)) throw new Error('Conciliación no normalizada.');
    if (command.expectedModelRevision !== model.revision) {
      siacFail_('CONFLICT', 'La revisión del modelo de evaluación cambió; vuelva a cargar.');
    }
    const { targetLayer, macrostructureId, targetId, decision, merged, resolvedBaseDigest } = command;

    if (targetLayer === 'macro') {
      const key = siac43MacroKey_(macrostructureId, targetId);
      const prev = model.macro.overrides.get(key);
      if (!prev) siacNotFound_();
      if (decision === 'keep_admin') {
        model.macro.overrides.set(key, { ...prev, baseItemDigest: resolvedBaseDigest, updatedAt: at, updatedBy: actor.email });
      } else if (decision === 'adopt_official') {
        const hasCustomOnly = (prev.defaultAreaIds && prev.defaultAreaIds.length > 0) ||
          (prev.defaultAssigneeKeys && prev.defaultAssigneeKeys.length > 0) ||
          prev.active === false;
        if (resolvedBaseDigest === 'MISSING' || !hasCustomOnly) {
          model.macro.overrides.delete(key);
        } else {
          const next = { ...prev, baseItemDigest: resolvedBaseDigest, updatedAt: at, updatedBy: actor.email };
          delete next.title;
          delete next.guidance;
          model.macro.overrides.set(key, next);
        }
      } else if (decision === 'merge') {
        model.macro.overrides.set(key, {
          ...prev,
          ...merged,
          baseItemDigest: resolvedBaseDigest,
          updatedAt: at,
          updatedBy: actor.email,
        });
      }
    } else {
      const prev = model.matrix.overrides.get(targetId);
      if (!prev) siacNotFound_();
      if (decision === 'keep_admin') {
        model.matrix.overrides.set(targetId, { ...prev, baseItemDigest: resolvedBaseDigest, updatedAt: at, updatedBy: actor.email });
      } else if (decision === 'adopt_official') {
        const hasCustomOnly = (prev.suggestedAssignees && prev.suggestedAssignees.length > 0) || prev.active === false;
        if (resolvedBaseDigest === 'MISSING' || !hasCustomOnly) {
          model.matrix.overrides.delete(targetId);
        } else {
          const next = { ...prev, baseItemDigest: resolvedBaseDigest, updatedAt: at, updatedBy: actor.email };
          delete next.text;
          delete next.leadAreas;
          delete next.supportAreas;
          delete next.recommendationIds;
          model.matrix.overrides.set(targetId, next);
        }
      } else if (decision === 'merge') {
        model.matrix.overrides.set(targetId, {
          ...prev,
          ...merged,
          baseItemDigest: resolvedBaseDigest,
          updatedAt: at,
          updatedBy: actor.email,
        });
      }
    }

    model.revision++;
    model.history.push({
      id,
      revision: model.revision,
      at,
      actor: actor.email,
      targetLayer,
      ...(macrostructureId ? { macrostructureId } : {}),
      action: 'reconcile',
      decision,
      targetId,
      summary: `Conciliación (${decision}) sobre ${targetId}`,
    });
    const receipt = {
      operationId: command.operationId,
      revision: model.revision,
      targetLayer,
      targetId,
      decision,
      replayed: false,
    };
    model.operations.set(opKey, { action, command, receipt });
    return receipt;
  }

  if (action === 'siac43ModelPropagateDrafts') {
    const command = siac43ValidatePropagateCommand_(state, rawCommand, false);
    if (!siacWorkflowEqual_(rawCommand, command)) throw new Error('Propagación de modelo no normalizada.');
    if (command.expectedModelRevision !== model.revision) {
      siacFail_('CONFLICT', 'La revisión del modelo de evaluación cambió; vuelva a cargar.');
    }
    const effTemplateAll = siac43EffectiveCatalog_(state, { includeInactive: true, includeAdminMeta: true })
      .find(t => t.id === command.macrostructureId);
    const effNodes = effTemplateAll ? effTemplateAll.nodes : [];

    const affectedReports = [];
    for (const reportId of command.reportIds) {
      const entry = state.reports.get(reportId);
      if (!entry || entry.report.macrostructureId !== command.macrostructureId) siacNotFound_();
      const current = entry.workflow ? siacWorkflowCurrent_(entry.workflow) : null;
      if (current && !siacWorkflowEditable_(current)) {
        siacFail_('INVALID_STATE', 'El informe no tiene una edición borrador editable.');
      }

      const nextSections = new Map();
      const updatedSectionIds = [];
      const addedSectionIds = [];
      const addedParentIds = [];
      const skippedSectionIds = [];

      for (const node of effNodes) {
        if (entry.sections.has(node.id)) {
          const sec = entry.sections.get(node.id);
          const st = entry.workflow?.sectionStatuses?.get(node.id)?.status;
          const isLocked = st === 'en_revision' || st === 'aprobado';
          if (isLocked) {
            skippedSectionIds.push(node.id);
            nextSections.set(node.id, sec);
          } else {
            const titleChanged = sec.title !== node.title;
            const guidanceChanged = (sec.guidance === undefined ? '' : sec.guidance) !==
              (node.guidance === undefined ? '' : node.guidance);
            if (titleChanged || guidanceChanged) {
              const updated = { ...sec, title: node.title, revision: sec.revision + 1 };
              if (node.guidance !== undefined) updated.guidance = node.guidance;
              else delete updated.guidance;
              nextSections.set(node.id, updated);
              updatedSectionIds.push(node.id);
            } else {
              nextSections.set(node.id, sec);
            }
          }
        } else if (node.active !== false) {
          const added = {
            id: node.id,
            parentId: node.parentId,
            title: node.title,
            kind: node.kind,
            ...(node.guidance === undefined ? {} : { guidance: node.guidance }),
            assignee: null,
            dueDate: null,
            content: '',
            revision: 0,
          };
          nextSections.set(node.id, added);
          addedSectionIds.push(node.id);
          if (node.parentId && !addedParentIds.includes(node.parentId)) {
            addedParentIds.push(node.parentId);
          }
        }
      }

      for (const [secId, sec] of entry.sections.entries()) {
        if (!nextSections.has(secId)) {
          nextSections.set(secId, sec);
        }
      }

      entry.sections = nextSections;
      affectedReports.push({
        reportId: entry.report.id,
        programId: entry.report.programId,
        reportTitle: entry.report.title,
        updatedSectionIds,
        addedSectionIds,
        addedParentIds,
        skippedSectionIds,
        updatedCount: updatedSectionIds.length,
        addedCount: addedSectionIds.length,
        focusSectionId: updatedSectionIds[0] || addedSectionIds[0] || null,
      });
    }

    model.revision++;
    model.draftPropagations.push({
      id,
      operationId: command.operationId,
      at,
      actor: actor.email,
      macrostructureId: command.macrostructureId,
      affectedReports,
    });
    model.history.push({
      id,
      revision: model.revision,
      at,
      actor: actor.email,
      targetLayer: 'macro',
      macrostructureId: command.macrostructureId,
      action: 'propagateDrafts',
      targetId: command.macrostructureId,
      summary: `Cambios propagados a ${affectedReports.length} borrador(es) de ${command.macrostructureId}`,
    });
    const receipt = {
      operationId: command.operationId,
      revision: model.revision,
      macrostructureId: command.macrostructureId,
      updatedReportCount: affectedReports.length,
      affectedReports: affectedReports.map(r => ({
        reportId: r.reportId,
        updatedCount: r.updatedCount,
        addedCount: r.addedCount,
        skippedCount: r.skippedSectionIds.length,
      })),
      replayed: false,
    };
    model.operations.set(opKey, { action, command, receipt });
    return receipt;
  }

  throw new Error('Operación v3 de modelo desconocida.');
}

function siac43ModelResolveActor_(actorKey, registry, text) {
  if (typeof siac43ResolveActor_ === 'function') {
    return siac43ResolveActor_(actorKey, registry, text);
  }
  const sanitize = typeof text === 'function' ? text : value => value;
  const raw = typeof actorKey === 'string' ? actorKey.trim() : '';
  if (!raw || raw.toLowerCase().includes('@actors.siac.invalid')) {
    return { principalId: null, actorName: 'Administración', actorEmail: '' };
  }
  return { principalId: null, actorName: sanitize(raw), actorEmail: siacEmail_(raw) ? sanitize(raw) : '' };
}

function siac43SanitizeModelAssigneeKeys_(keys, registry, text) {
  if (!Array.isArray(keys)) return [];
  const out = [];
  const seen = new Set();
  for (const key of keys) {
    if (typeof key !== 'string' || !key) continue;
    const resolved = siac43ModelResolveActor_(key, registry, text);
    const val = resolved.principalId || (key.toLowerCase().includes('@actors.siac.invalid') ? null : key);
    if (val && !seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

function siac43SanitizeModelActorMeta_(item, registry, text) {
  const out = { ...item };
  if (out.createdBy !== undefined) {
    const cActor = siac43ModelResolveActor_(out.createdBy, registry, text);
    out.createdByName = cActor.actorName;
    out.createdByEmail = cActor.actorEmail;
    delete out.createdBy;
  }
  if (out.updatedBy !== undefined) {
    const uActor = siac43ModelResolveActor_(out.updatedBy, registry, text);
    out.updatedByName = uActor.actorName;
    out.updatedByEmail = uActor.actorEmail;
    delete out.updatedBy;
  }
  return out;
}

function siac43ModelGetDto_(state, registry, text) {
  const sanitize = typeof text === 'function' ? text : value => value;
  const taxonomy = siac43Taxonomy_();
  const model = siac43EnsureModelState_(state);
  const usageStats = siac43ModelUsageStats_(state);
  const rawPending = siac43ComputeModelReconciliation_(state);
  const pendingReconciliation = {
    count: rawPending.count,
    items: (rawPending.items || []).map(item => {
      const next = { ...item };
      if (next.adminValues) {
        const av = { ...next.adminValues };
        if (Array.isArray(av.defaultAssigneeKeys)) {
          av.defaultAssigneeKeys = siac43SanitizeModelAssigneeKeys_(av.defaultAssigneeKeys, registry, sanitize);
        }
        if (Array.isArray(av.suggestedAssignees)) {
          av.suggestedAssignees = siac43SanitizeModelAssigneeKeys_(av.suggestedAssignees, registry, sanitize);
        }
        next.adminValues = av;
      }
      return next;
    }),
  };
  const recIds = new Set(pendingReconciliation.items.map(item => item.id));

  const effectiveCatalog = siac43EffectiveCatalog_(state, {
    includeInactive: true,
    includeAdminMeta: true,
    usageStats,
  });
  const macrostructures = effectiveCatalog.map(template => {
    const nodes = template.nodes.map(n => {
      const clean = siac43SanitizeModelActorMeta_(n, registry, sanitize);
      if (Array.isArray(clean.defaultAssigneeKeys)) {
        clean.defaultAssigneeKeys = siac43SanitizeModelAssigneeKeys_(clean.defaultAssigneeKeys, registry, sanitize);
      }
      return {
        ...clean,
        title: sanitize(clean.title),
        ...(clean.guidance === undefined ? {} : { guidance: sanitize(clean.guidance) }),
        ...(clean.officialTitle !== undefined && clean.officialTitle !== null ? { officialTitle: sanitize(clean.officialTitle) } : {}),
        ...(clean.officialGuidance !== undefined && clean.officialGuidance !== null ? { officialGuidance: sanitize(clean.officialGuidance) } : {}),
        hasPendingReconciliation: recIds.has(`macro:${template.id}:${clean.id}`),
      };
    });
    const aspects = nodes.filter(n => n.kind === 'aspect');
    return {
      id: template.id,
      title: sanitize(template.title),
      year: template.year,
      source: template.source,
      sectionCount: nodes.filter(n => n.active !== false).length,
      totalNodeCount: nodes.length,
      aspectCount: aspects.length,
      activeAspectCount: aspects.filter(n => n.active !== false).length,
      nodes,
    };
  });

  const effMatrix = siac43EffectiveMatrix_(state, { usageStats, includeAdminMeta: true });
  const matrix = {
    ...effMatrix,
    ...(effMatrix.sourceFile === undefined ? {} : { sourceFile: sanitize(effMatrix.sourceFile) }),
    ...(effMatrix.discrepancyNote === undefined ? {} : { discrepancyNote: sanitize(effMatrix.discrepancyNote) }),
    factors: effMatrix.factors.map(f => ({ ...f, name: sanitize(f.name) })),
    characteristics: effMatrix.characteristics.map(c => ({ ...c, name: sanitize(c.name) })),
    recommendations: effMatrix.recommendations.map(r => ({ ...r, summary: sanitize(r.summary) })),
    aspects: effMatrix.aspects.map(a => {
      const clean = siac43SanitizeModelActorMeta_(a, registry, sanitize);
      if (Array.isArray(clean.suggestedAssignees)) {
        clean.suggestedAssignees = siac43SanitizeModelAssigneeKeys_(clean.suggestedAssignees, registry, sanitize);
      }
      return {
        ...clean,
        factorName: sanitize(clean.factorName),
        characteristicName: sanitize(clean.characteristicName),
        text: sanitize(clean.text),
        ...(clean.officialText !== null && clean.officialText !== undefined ? { officialText: sanitize(clean.officialText) } : {}),
        hasPendingReconciliation: recIds.has(`matrix:${clean.code}`),
      };
    }),
  };

  const draftTargets = [];
  for (const entry of state.reports.values()) {
    if (entry.report.archived === true) continue;
    const current = entry.workflow ? siacWorkflowCurrent_(entry.workflow) : null;
    if (current && !siacWorkflowEditable_(current)) continue;
    draftTargets.push({
      reportId: entry.report.id,
      programId: entry.report.programId,
      programName: sanitize(state.programs.get(entry.report.programId)?.name ?? ''),
      title: sanitize(entry.report.title),
      macrostructureId: entry.report.macrostructureId,
      editionId: current ? current.editionId : null,
      workflowState: current ? current.state : 'Sin activar',
      sectionCount: entry.sections.size,
    });
  }

  const baseDigest = siac43CatalogDigest_(JSON.stringify({
    macro: siacCatalog_().map(t => ({ id: t.id, title: t.title, nodes: t.nodes })),
    matrix: siac43MatrixData_(),
  }));

  const usagePlain = {
    macroNodes: Object.fromEntries(usageStats.macroNodes.entries()),
    matrixAspects: Object.fromEntries(usageStats.matrixAspects.entries()),
  };

  const history = model.history.map(item => {
    const resolved = siac43ModelResolveActor_(item.actor, registry, sanitize);
    return {
      ...item,
      actor: resolved.actorName,
      actorName: resolved.actorName,
      actorEmail: resolved.actorEmail,
      ...(resolved.principalId ? { actorPrincipalId: resolved.principalId } : {}),
      summary: sanitize(item.summary),
    };
  });

  return {
    revision: model.revision,
    catalogVersion: taxonomy.version,
    baseDigest,
    macrostructures,
    matrix,
    usageStats: usagePlain,
    pendingReconciliation,
    draftTargets,
    history,
  };
}

function siac43ModelGetRpc_(runtime, payload, token) {
  if (!siacObject_(payload) || !siacHasOnlyFields_(payload, [])) siacInput_('la solicitud');
  return runtime.journalTransaction((events, _append, store) => {
    const registry = runtime.registry.state(store);
    const checkSession = () => siacGmailSession_(runtime, token, store, registry);
    const principal = checkSession();
    const canModel = typeof siac44HasCap_ === 'function' ? siac44HasCap_(principal, 'model') : siacGmailGrant_(principal, 'admin');
    if (!canModel) siacNotFound_();
    const state = siacReplay_(events);
    const text = siacGmailText_(runtime.config);
    const dto = siac43ModelGetDto_(state, registry, text);
    checkSession();
    return dto;
  });
}

function siac43CommitModelEvent_(runtime, action, token, buildCommand, validateNewCommand) {
  return runtime.journalTransaction((events, append, store) => {
    const registry = runtime.registry.state(store);
    const checkSession = () => siacGmailSession_(runtime, token, store, registry);
    const principal = checkSession();
    const canModel = typeof siac44HasCap_ === 'function' ? siac44HasCap_(principal, 'model') : siacGmailGrant_(principal, 'admin');
    if (!canModel) siacNotFound_();
    const state = siacReplay_(events);
    const model = siac43EnsureModelState_(state);
    const command = buildCommand(state, registry);
    const actor = { email: principal.journalActorKey, role: 'coordinator' };
    const opKey = `${actor.email}:${command.operationId}`;
    const prior = model.operations.get(opKey);
    if (prior) {
      if (prior.action !== action || !siacWorkflowEqual_(prior.command, command)) {
        siacFail_('CONFLICT', 'La clave de operación ya se usó con otros valores.');
      }
      checkSession();
      return { ...prior.receipt, replayed: true };
    }
    if (validateNewCommand) validateNewCommand(state, command);
    if (command.expectedModelRevision !== model.revision) {
      siacFail_('CONFLICT', 'La revisión del modelo de evaluación cambió; vuelva a cargar.');
    }

    siacRequireEventCapacity_(events, runtime.config.eventCapacity);
    const eventId = Utilities.getUuid();
    if (state.eventIds.has(eventId)) siacFail_('CONFLICT', 'Colisión en el identificador del evento.');
    const event = {
      v: 3,
      id: eventId,
      at: new Date().toISOString(),
      actor,
      action,
      data: { command },
    };
    const receipt = siac43ProjectModelEvent_(state, event);
    checkSession();
    append(event);
    checkSession();
    return receipt;
  });
}

function siac43ModelMutateRpc_(runtime, payload, token) {
  return siac43CommitModelEvent_(runtime, 'siac43ModelMutate', token,
    (state, registry) => siac43ValidateModelMutationCommand_(state, payload, registry, true));
}

function siac43ModelReconcileRpc_(runtime, payload, token) {
  return siac43CommitModelEvent_(runtime, 'siac43ModelReconcile', token,
    (state, registry) => siac43ValidateReconcileCommand_(state, payload, registry, true));
}

function siac43ModelPropagateDraftsRpc_(runtime, payload, token) {
  return siac43CommitModelEvent_(runtime, 'siac43ModelPropagateDrafts', token,
    state => {
      // El evento conserva los destinos, no la omisión original de reportIds.
      // Un reintento implícito solo coincide si la selección actual reproduce esos destinos.
      const intent = siac43NormalizePropagateIntent_(payload);
      return siac43SealPropagateCommand_(state, intent, true);
    },
    (state, command) => siac43ValidatePropagateTargets_(state, command, true));
}
