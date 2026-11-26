// Server-only Excel roster adapter: validates payloads, keeps bounded MAC'd
// previews outside the durable registry, and commits one atomic batch event.
function siac42ExcelRegistryInput_(field, value) {
  if (field === 'receipt') {
    if (!siacGmailFields_(value, ['previewId', 'created', 'updated', 'unchanged']) ||
        typeof value.previewId !== 'string' || !/^[A-Za-z0-9_-]{24,128}$/.test(value.previewId) ||
        ![value.created, value.updated, value.unchanged].every(n => Number.isSafeInteger(n) && n >= 0)) {
      siacGmailDeny_();
    }
    return {
      previewId: value.previewId, created: value.created,
      updated: value.updated, unchanged: value.unchanged,
    };
  }
  if (field !== 'changes' || !Array.isArray(value) || value.length < 1 || value.length > 500) siacGmailDeny_();
  const seen = new Set();
  return value.map(change => {
    const withGrants = siacGmailOwn_(change ?? {}, 'grants');
    const keys = withGrants ? ['id', 'email', 'name', 'grants'] : ['id', 'email', 'name'];
    if (!siacGmailFields_(change, keys)) siacGmailDeny_();
    const email = siacGmailCanonicalEmail_(change.email);
    const mailbox = email && siacGmailMailboxKey_(email);
    if (!email || !mailbox || seen.has(mailbox)) siacGmailDeny_();
    seen.add(mailbox);
    if (change.id !== null && !siacGmailValue32_(change.id)) siacGmailDeny_();
    if (change.id === null && !withGrants) siacGmailDeny_();
    const name = siac42PlanningName_(change.name);
    if (!withGrants) return { id: change.id, email, name };
    const grants = siacGmailRegistryGrants_(change.grants);
    if (!grants.length) siacGmailDeny_();
    return { id: change.id, email, name, grants };
  });
}

function siac42ExcelRegistryApply_(view, event, helpers) {
  const { id, actor, input, data } = event;
  const { createdIds, actorEpoch } = data;
  if (!Number.isSafeInteger(actorEpoch) || actorEpoch < 0 || !Array.isArray(createdIds)) siacGmailDeny_();
  const previewId = input.receipt.previewId;
  if (view.excelReceipts == null) view.excelReceipts = new Map();
  if (view.excelReceipts.has(previewId)) siacGmailDeny_();
  const assigned = new Map();
  for (const item of createdIds) {
    if (!siacGmailFields_(item, ['email', 'principalId']) || !siacGmailValue32_(item.principalId) ||
        assigned.has(item.email)) siacGmailDeny_();
    assigned.set(item.email, item.principalId);
  }
  const seenMailboxes = new Set();
  let created = 0, updated = 0;
  for (const change of input.changes) {
    const mailbox = siacGmailMailboxKey_(change.email);
    if (!mailbox || mailbox === helpers.owner || seenMailboxes.has(mailbox)) siacGmailDeny_();
    seenMailboxes.add(mailbox);
    const matches = [...view.principals.values()].filter(other => siacGmailMailboxKey_(other.email) === mailbox);
    if (change.id === null) {
      if (matches.length || !assigned.has(change.email)) siacGmailDeny_();
      const principal = helpers.newPrincipal(view, assigned.get(change.email), change.email);
      principal.name = change.name;
      principal.intendedGrants = change.grants.map(grant => ({ ...grant }));
      principal.version = 1;
      created++;
    } else {
      const principal = view.principals.get(change.id);
      if (!principal || principal.id === actor || principal.email !== change.email ||
          matches.length !== 1 || matches[0] !== principal ||
          !['pending', 'bound'].includes(principal.status)) siacGmailDeny_();
      principal.name = change.name;
      if (siacGmailOwn_(change, 'grants')) {
        const nextGrants = change.grants.map(grant => ({ ...grant }));
        if (principal.status === 'pending') {
          if (JSON.stringify(principal.intendedGrants ?? []) !== JSON.stringify(nextGrants)) {
            principal.intendedGrants = nextGrants;
            principal.epoch++;
          }
        } else if (JSON.stringify(principal.grants) !== JSON.stringify(nextGrants)) {
          principal.grants = nextGrants;
          principal.epoch++;
        }
      }
      principal.version = (principal.version ?? 0) + 1;
      updated++;
    }
  }
  if (created !== input.receipt.created || updated !== input.receipt.updated || assigned.size !== created) siacGmailDeny_();
  view.excelReceipts.set(previewId, { previewId, actorId: actor, actorEpoch, receipt: { ...input.receipt } });
}

function siac42ExcelPreviewPort_(cache, options) {
  const { authScope, now, random, mac, requireOpen } = options ?? {};
  const maxEntry = 90000;
  const keyFor = id => `siac42:excel:preview:${authScope}:${id}`;
  function getPreview(id) {
    requireOpen();
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{24,128}$/.test(id)) return null;
    const key = keyFor(id);
    const raw = cache.get(key);
    if (typeof raw !== 'string' || !raw.length || raw.length > maxEntry) return null;
    try {
      const parsed = JSON.parse(raw);
      if (!siacGmailFields_(parsed, ['text', 'tag']) || typeof parsed.text !== 'string' ||
          !siacGmailEqual_(mac(key, parsed.text), parsed.tag)) return null;
      const entry = JSON.parse(parsed.text);
      if (!Number.isSafeInteger(entry?.expiresAt) || entry.expiresAt <= now()) return null;
      return entry;
    } catch (_) {
      return null;
    }
  }
  function savePreview(record) {
    requireOpen();
    const key = keyFor(record.id);
    const text = JSON.stringify(record);
    const wrapped = JSON.stringify({ text, tag: mac(key, text) });
    if (wrapped.length > maxEntry) return false;
    const ttl = Math.max(1, Math.min(21600, Math.ceil((record.expiresAt - now()) / 1000)));
    cache.put(key, wrapped, ttl);
    return true;
  }
  return Object.freeze({ getPreview, savePreview, now, random });
}

function siac42ExcelDefaultPreview_(runtime, store) {
  if (typeof runtime.excelPreview === 'function') return runtime.excelPreview(store);
  const { config } = runtime;
  const secretBytes = config.secret.match(/../g).map(pair => parseInt(pair, 16) << 24 >> 24);
  const mac = (key, text) => Utilities.base64EncodeWebSafe(
    Utilities.computeHmacSha256Signature(Utilities.newBlob(JSON.stringify([key, text])).getBytes(), secretBytes)
  ).replace(/=+$/, '');
  const authScope = mac('siac42-excel-scope', JSON.stringify([config.spreadsheetId, config.journalId, config.ownerEmail]));
  const cache = CacheService.getScriptCache();
  return siac42ExcelPreviewPort_(cache, {
    authScope, now: () => Date.now(),
    random: () => `xl_${Utilities.base64EncodeWebSafe(Utilities.computeDigest(
      Utilities.DigestAlgorithm.SHA_256, Utilities.getUuid(), Utilities.Charset.UTF_8)).replace(/=+$/, '')}`,
    mac, requireOpen() {},
  });
}

function siac42ExcelBytes_(encoded) {
  if (typeof encoded !== 'string' || !encoded.length || encoded.length % 4 !== 0 ||
      encoded.length > 4 * Math.ceil(1048576 / 3) || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    siacFail_('USERS_XLSX_FORMAT', 'El archivo no es un Excel compatible con el padrón.');
  }
  const bytes = Utilities.base64Decode(encoded);
  if (!Array.isArray(bytes) || bytes.length < 22 || bytes.length > 1048576 ||
      Utilities.base64Encode(bytes) !== encoded) {
    siacFail_('USERS_XLSX_FORMAT', 'El archivo no es un Excel compatible con el padrón.');
  }
  return bytes;
}

function siac42ExcelGateway_(runtime, action, payload, token) {
  if (!['siac42UsersTemplate', 'siac42UsersPreview', 'siac42UsersPreviewEdit', 'siac42UsersApply'].includes(action)) {
    siacFail_('INVALID_ACTION', 'Operación no reconocida.');
  }
  if (!siacObject_(payload)) siacInput_('la solicitud');
  if (action === 'siac42UsersTemplate' && !siacHasOnlyFields_(payload, [])) siacInput_('la solicitud');
  if (action === 'siac42UsersPreview' && (!siacHasOnlyFields_(payload, ['fileName', 'base64']) ||
      typeof payload.fileName !== 'string' || typeof payload.base64 !== 'string')) siacInput_('la solicitud');
  if (action === 'siac42UsersPreviewEdit' && (!siacHasOnlyFields_(payload, ['id', 'name']) ||
      typeof payload.id !== 'string' || typeof payload.name !== 'string')) siacInput_('la solicitud');
  if (action === 'siac42UsersApply' && (!siacHasOnlyFields_(payload, ['previewId', 'reviewed']) ||
      typeof payload.previewId !== 'string' || typeof payload.reviewed !== 'boolean')) siacInput_('la solicitud');

  let decodedBytes;
  if (action === 'siac42UsersPreview') decodedBytes = siac42ExcelBytes_(payload.base64);

  let nowValue = Date.now(), nextPreviewId = null, counter = 0, principalsCount = 0;
  const capacityLimit = typeof SIAC_GMAIL_REGISTRY_USERS_ === 'number' ? SIAC_GMAIL_REGISTRY_USERS_ : 16;
  const fallbackId = () => `xl_${Utilities.base64EncodeWebSafe(Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256, `${Utilities.getUuid()}/${++counter}`, Utilities.Charset.UTF_8)).replace(/=+$/, '')}`;
  const service = siac42UsersExcel_({
    ownerEmail: runtime.config.ownerEmail,
    now: () => nowValue,
    newPreviewId: () => nextPreviewId ?? fallbackId(),
    transaction(work) {
      return runtime.transaction(store => {
        const view = runtime.registry.state(store);
        principalsCount = view.principals.size;
        const session = runtime.auth.session(token, store);
        const actor = session && view.principals.get(session.id);
        const resolved = actor?.active === true && actor.epoch === session.epoch &&
          actor.journalActorKey === session.journalActorKey ? actor : null;
        let state;
        const journal = () => { if (state == null) state = siac42PlanningJournal_(runtime, store); return state; };
        const previewPort = siac42ExcelDefaultPreview_(runtime, store);
        if (typeof previewPort?.now === 'function') nowValue = previewPort.now();
        nextPreviewId = typeof previewPort?.random === 'function' ? previewPort.random('excel-preview') : null;
        return work({
          principal: () => resolved ? {
            id: resolved.id, email: resolved.email, active: resolved.active, epoch: resolved.epoch,
            grants: resolved.grants.map(grant => ({ ...grant })),
          } : null,
          listUsers: () => [...view.principals.values()].map(p => ({
            id: p.id, email: p.email, name: p.name ?? '', status: p.status,
            version: p.version ?? p.epoch,
            grants: (p.status === 'pending' ? p.intendedGrants ?? [] : p.grants).map(grant => ({ ...grant })),
          })),
          validateGrant: grant => siac42PlanningGrantExists_(journal(), grant),
          getPreview(id) {
            const committed = view.excelReceipts?.get(id);
            if (committed) {
              const committer = view.principals.get(committed.actorId);
              return {
                id,
                actor: { id: committed.actorId, email: committer?.email ?? '', epoch: committed.actorEpoch },
                receipt: { ...committed.receipt },
              };
            }
            return previewPort.getPreview(id);
          },
          savePreview(record) {
            let entry = record;
            if (entry?.kind === 'import' && entry.canApply === true) {
              const newCount = entry.commands.filter(command => command.expected === null).length;
              if (principalsCount + newCount > capacityLimit) {
                entry = { ...entry, canApply: false, commands: [] };
              }
            }
            return previewPort.savePreview(entry);
          },
          commitPreview({ previewId, actorId, changes, receipt }) {
            if (!resolved || resolved.id !== actorId) return false;
            runtime.registry.mutate(store, { id: resolved.id, epoch: resolved.epoch }, {
              requestId: previewId, action: 'excelRosterBatch', changes, receipt,
            });
            return true;
          },
        });
      });
    },
  });

  try {
    switch (action) {
      case 'siac42UsersTemplate': return service.template();
      case 'siac42UsersPreview': {
        const preview = service.preview({ fileName: payload.fileName, bytes: decodedBytes });
        const remaining = Math.max(0, capacityLimit - principalsCount);
        let newSeen = 0;
        for (const row of preview.rows) {
          if (row.status === 'new' && ++newSeen > remaining) {
            row.status = 'conflict';
            if (!row.issues.includes('registry-capacity')) row.issues.push('registry-capacity');
            preview.canApply = false;
          }
        }
        return preview;
      }
      case 'siac42UsersPreviewEdit': return service.previewEdit(payload);
      case 'siac42UsersApply': return service.apply(payload);
    }
  } catch (error) {
    if (!(error instanceof SiacError_) && typeof error?.code === 'string' && error.code.startsWith('USERS_')) {
      siacFail_(error.code, error.message);
    }
    throw error;
  }
}
