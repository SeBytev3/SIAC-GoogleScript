// Private entry points for the Gmail staging project. Do not expose the
// runtime, editor commands, or provider errors through google.script.run.
const SIAC_GMAIL_READY_ = 'SIAC_GMAIL_READY';
const SIAC_GMAIL_INSTALL_MANIFEST_ = 'SIAC_GMAIL_INSTALL_MANIFEST';
const SIAC_GMAIL_AUTH_PREFIX_ = 'SIAC_GMAIL_AUTH_V1_';
const SIAC_GMAIL_AUTH_TYPES_ = Object.freeze({
  'begin-quota': { lifetime: 5 * 60000, maxBytes: 240 },
  state: { lifetime: 5 * 60000, maxBytes: 820 },
  handoff: { lifetime: 2 * 60000, maxBytes: 700 },
  session: { lifetime: 30 * 60000, maxBytes: 280 },
});
const SIAC_GMAIL_AUTH_CONFIG_BYTES_ = 64000;

function siacGmailRuntimeSettings_(properties) {
  const p = key => properties.getProperty(`SIAC_GMAIL_${key}`);
  const bool = key => {
    const value = p(key);
    if (![null, 'true', 'false'].includes(value)) siacGmailDeny_();
    return value === 'true';
  };
  const id = (key, min = 1) => {
    const value = p(key);
    if (!siacWorkspaceDriveId_(value) || value.length < min) siacGmailDeny_();
    return value;
  };
  const ownerEmail = p('OWNER_EMAIL'), master = p('SECRET');
  if (!ownerEmail || siacGmailCanonicalEmail_(ownerEmail) !== ownerEmail ||
      typeof master !== 'string' || !/^[a-fA-F0-9]{64}$/.test(master) || /^0{64}$/.test(master) ||
      Session.getEffectiveUser()?.getEmail() !== ownerEmail || !siacGmailOidcReady_()) siacGmailDeny_();
  const spreadsheetId = id('SPREADSHEET_ID', 20), journalId = id('JOURNAL_ID', 20);
  const evidenceFolderId = id('EVIDENCE_FOLDER_ID'), docsFolderId = id('DOCS_FOLDER_ID');
  if (new Set([spreadsheetId, journalId, evidenceFolderId, docsFolderId]).size !== 4) siacGmailDeny_();
  const capacity = p('EVENT_CAPACITY');
  const eventCapacity = capacity === null ? SIAC_WORKSPACE_EVENT_CAPACITY_ : Number(capacity);
  if (capacity !== null && (String(eventCapacity) !== capacity || !Number.isSafeInteger(eventCapacity) ||
      eventCapacity < 1 || eventCapacity > SIAC_WORKSPACE_EVENT_CAPACITY_)) siacGmailDeny_();
  const clientId = p('OAUTH_CLIENT_ID'), clientSecret = p('OAUTH_CLIENT_SECRET'), redirectUri = p('OAUTH_REDIRECT_URI');
  const authRevision = p('AUTH_REVISION');
  if (!siacGmailAscii_(clientId, 256) || !siacGmailAscii_(clientSecret, 256) ||
      !siacGmailAscii_(redirectUri, 512) ||
      !/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(redirectUri) ||
      (authRevision !== null && !siacWorkspaceDriveId_(authRevision))) siacGmailDeny_();
  const raw = p('POLICY_JSON');
  if (typeof raw !== 'string' || raw.length > 9000) siacGmailDeny_();
  const policy = siacGmailJson_(raw);
  const sectionKeys = ['requiredSectionIds', 'requiredTableSectionIds', 'requiredEvidenceSectionIds'];
  if (Object.keys(policy).some(key => !['separateDuties', 'allowCoassignment', ...sectionKeys].includes(key)) ||
      policy.separateDuties !== true || typeof policy.allowCoassignment !== 'boolean' ||
      !siacGmailOwn_(policy, 'requiredSectionIds')) siacGmailDeny_();
  for (const key of sectionKeys) {
    if (!siacGmailOwn_(policy, key)) continue;
    const values = policy[key];
    if (!Array.isArray(values) || new Set(values).size !== values.length || values.some(value =>
      typeof value !== 'string' || !value.length || value.length > 160 || value !== value.trim() ||
      /[\x00-\x1f\x7f\u2028\u2029]/.test(value))) siacGmailDeny_();
    Object.freeze(values);
  }
  return {
    enabled: bool('ENABLED'), paused: p('ENABLED') === 'false', setup: bool('SETUP_ENABLED'), master: master.toLowerCase(),
    oauth: { clientId, clientSecret, redirectUri }, authRevision,
    custody: { spreadsheetId, journalId, eventCapacity, ownerEmail, evidenceFolderId, docsFolderId,
      workflowPolicy: Object.freeze(policy), docsExport: bool('DOCS_EXPORT_ENABLED') },
  };
}

function siacGmailRuntimeCrypto_(settings) {
  const master = settings.master.match(/../g).map(pair => parseInt(pair, 16) << 24 >> 24);
  const sign = (key, ...fields) => Utilities.computeHmacSha256Signature(
    Utilities.newBlob(JSON.stringify(fields)).getBytes(), key);
  const base64 = bytes => {
    const value = Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
    if (!siacGmailValue32_(value)) siacGmailDeny_();
    return value;
  };
  const { spreadsheetId, journalId, ownerEmail } = settings.custody;
  const derive = label => sign(master, 'siac-gmail-runtime-v1', label, spreadsheetId, journalId, ownerEmail);
  const ledgerKey = derive('ledgers'), authKey = derive('volatile-auth'), randomKey = derive('random');
  return {
    mac: (label, text) => base64(sign(ledgerKey, label, text)),
    volatileMac: (label, text) => base64(sign(authKey, label, text)),
    authScope: base64(sign(authKey, 'oauth-config', settings.oauth, settings.authRevision)),
    storageSecret: siacGmailHex_(derive('evidence-storage')),
    digest: text => base64(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8)),
    random: purpose => {
      const uuid = Utilities.getUuid();
      if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(uuid)) siacGmailDeny_();
      return base64(sign(randomKey, purpose, uuid));
    },
  };
}

function siacGmailRuntimeStore_(properties, crypto, now, requireOpen) {
  const projectPrefix = SIAC_GMAIL_AUTH_PREFIX_, prefix = `${projectPrefix}${crypto.authScope}:`;
  const all = new Map();
  const counts = { quota: 0, artifact: 0 };
  // T1 consumes each preceding artifact. One start can live for <37 min
  // total and at most 3 starts fit in each 5 min.
  const limits = { quota: SIAC_GMAIL_REGISTRY_USERS_, artifact: SIAC_GMAIL_REGISTRY_USERS_ * 3 * Math.ceil((5 + 2 + 30) / 5) };
  const size = siacWorkspaceUtf8Bytes_;
  const liveKey = /^gmail:auth:(begin-quota|state|handoff|session):([A-Za-z0-9_-]{43})$/;
  const keyDetails = key => {
    const match = typeof key === 'string' && liveKey.exec(key);
    if (!match || !siacGmailValue32_(match[2])) siacGmailDeny_();
    return { type: SIAC_GMAIL_AUTH_TYPES_[match[1]], kind: match[1] === 'begin-quota' ? 'quota' : 'artifact' };
  };
  const storageKey = key => {
    requireOpen();
    keyDetails(key);
    return prefix + key;
  };
  // Include the complete property names as well as the authenticated values.
  // Keep the configuration budget separate; no live row is evicted to fit it.
  const fullKeyBytes = kind => prefix.length + `gmail:auth:${kind}:`.length + 43;
  const maxArtifactBytes = Math.max(...['state', 'handoff', 'session'].map(kind =>
    fullKeyBytes(kind) + SIAC_GMAIL_AUTH_TYPES_[kind].maxBytes));
  const worst = limits.artifact * maxArtifactBytes +
    limits.quota * (fullKeyBytes('begin-quota') + SIAC_GMAIL_AUTH_TYPES_['begin-quota'].maxBytes) +
    SIAC_GMAIL_AUTH_CONFIG_BYTES_;
  if (worst >= 500000) siacGmailDeny_();
  let configBytes = 0;
  const discard = [];
  for (const [key, raw] of Object.entries(properties.getProperties())) {
    if (!key.startsWith(projectPrefix)) {
      configBytes += size(key) + size(raw);
      continue;
    }
    const namespaceEnd = projectPrefix.length + 43;
    if (!siacGmailValue32_(key.slice(projectPrefix.length, namespaceEnd)) || key[namespaceEnd] !== ':') siacGmailDeny_();
    const { type, kind } = keyDetails(key.slice(namespaceEnd + 1));
    if (!key.startsWith(prefix)) {
      discard.push(key); // A changed OAuth binding invalidates only ephemeral records.
      continue;
    }
    if (size(raw) > type.maxBytes) siacGmailDeny_();
    const wrapped = siacGmailJson_(raw);
    if (!siacGmailFields_(wrapped, ['text', 'tag']) || typeof wrapped.text !== 'string' ||
        !siacGmailEqual_(crypto.volatileMac(key, wrapped.text), wrapped.tag)) siacGmailDeny_();
    const entry = siacGmailJson_(wrapped.text);
    if (!siacGmailFields_(entry, ['expiresAt', 'row']) || !siacGmailClock_(entry.expiresAt)) siacGmailDeny_();
    if (entry.expiresAt <= now()) discard.push(key);
    else {
      counts[kind]++;
      all.set(key, entry);
    }
  }
  if (configBytes > SIAC_GMAIL_AUTH_CONFIG_BYTES_ ||
      Object.keys(limits).some(kind => counts[kind] > limits[kind])) siacGmailDeny_();
  for (const key of discard) properties.deleteProperty(key);
  return Object.freeze({
    get(key) {
      const entry = all.get(storageKey(key));
      return entry && entry.expiresAt > now() ? JSON.parse(JSON.stringify(entry.row)) : null;
    },
    set(key, row, expiresAt) {
      const stored = storageKey(key), at = now();
      const { type, kind } = keyDetails(key);
      const fresh = !all.has(stored);
      if ((fresh && counts[kind] >= limits[kind]) || !siacGmailClock_(expiresAt) ||
          expiresAt <= at || expiresAt > at + type.lifetime ||
          (kind === 'quota' ? (!Array.isArray(row) || row.length > 3) :
            (!siacGmailRecord_(row) || row.expiresAt !== expiresAt))) siacGmailDeny_();
      const text = JSON.stringify({ expiresAt, row });
      const raw = JSON.stringify({ text, tag: crypto.volatileMac(stored, text) });
      if (size(raw) > type.maxBytes) siacGmailDeny_();
      properties.setProperty(stored, raw);
      if (fresh) counts[kind]++;
      all.set(stored, JSON.parse(text));
    },
    remove(key) {
      const stored = storageKey(key);
      properties.deleteProperty(stored);
      if (all.delete(stored)) counts[keyDetails(key).kind]--;
    },
  });
}

function siacGmailRuntime_() {
  return siacGmailGuard_(() => siacGmailRuntimeBuilder_().runtime);
}

function siacGmailInitializeFromEditor_() {
  return siacGmailGuard_(() => siacGmailRuntimeBuilder_().initialize());
}

// Invite first (may be paused). The candidate completes Google verification
// while enabled, without a session. Then bind the exact observed sub while
// enabled. When using the editor's no-argument runner, set the input JSON
// property and inspect the receipt with the editor debugger (never log codes).
function siacGmailBootstrapInviteFromEditor_(input) {
  const receipt = siacGmailGuard_(() => siacGmailRuntimeBuilder_().bootstrap('bootstrapInvite', input));
  return receipt;
}

function siacGmailBootstrapCandidateFromEditor_() {
  const pending = siacGmailGuard_(() => siacGmailRuntimeBuilder_().candidate());
  return pending;
}

function siacGmailBootstrapBindFromEditor_(input) {
  return siacGmailGuard_(() => siacGmailRuntimeBuilder_().bootstrap('bootstrapBind', input));
}

function siacGmailBootstrapCancelFromEditor_(input) {
  return siacGmailGuard_(() => siacGmailRuntimeBuilder_().bootstrap('bootstrapCancel', input));
}

function siacGmailBootstrapBindReceiptFromEditor_(input) {
  const receipt = siacGmailGuard_(() => siacGmailRuntimeBuilder_().bootstrapReceipt(input));
  return receipt;
}

function siacGmailRecoverAdminAdmissionFromEditor_(input) {
  const receipt = siacGmailGuard_(() => siacGmailRuntimeBuilder_().bootstrap('recoverAdminAdmission', input));
  return receipt;
}

function siacGmailReconcileFromEditor_() {
  return siacGmailGuard_(() => siacGmailRuntimeBuilder_().reconcile());
}

function siacGmailRuntimeBuilder_() {
  const properties = PropertiesService.getScriptProperties();
  const settings = siacGmailRuntimeSettings_(properties);
  const expectedSettings = JSON.stringify(settings);
  const crypto = siacGmailRuntimeCrypto_(settings);
  const config = Object.freeze({ ...settings.custody, secret: crypto.storageSecret });
  const { spreadsheetId, ownerEmail } = config;
  const { mac, digest, random } = crypto;
  const fence = siacGmailWriteFence_(properties, mac);
  const db = siacGmailRegistrySheets_({ config, properties, mac, fence });
  const ready = siacGmailSealedProperty_(properties, mac, SIAC_GMAIL_READY_);
  const install = siacGmailSealedProperty_(properties, mac, SIAC_GMAIL_INSTALL_MANIFEST_);
  const custodyTag = mac('installed-folders', JSON.stringify([config.evidenceFolderId, config.docsFolderId]));
  const setupKinds = ['setup-legacy', 'setup-journal', 'setup-claims', 'setup-registry'];
  const scopes = new WeakMap();
  const now = () => Date.now();

  function currentSettings() {
    const latest = siacGmailRuntimeSettings_(properties);
    if (JSON.stringify(latest) !== expectedSettings) siacGmailDeny_();
    return latest;
  }
  function requireReady() {
    const installed = ready.get();
    if (!siacGmailFields_(installed, ['version', 'custodyTag']) || installed.version !== 1 ||
        !siacGmailEqual_(custodyTag, installed.custodyTag) ||
        installation().steps.length !== setupKinds.length) siacGmailDeny_();
  }
  function requireConfig() {
    return siacGmailGuard_(() => {
      if (!currentSettings().enabled) siacGmailDeny_();
      requireReady();
      return config;
    });
  }
  function editor(mode) {
    const latest = currentSettings();
    if (!latest.setup || Session.getActiveUser()?.getEmail() !== ownerEmail ||
        (mode === 'paused' && !latest.paused) || (mode === 'enabled' && !latest.enabled)) siacGmailDeny_();
  }
  const workbook = () => siacGmailGuard_(() => siacWorkspaceDrivePrivateClaimsWorkbook_(config));
  function privateCustody() {
    workbook();
    siacGmailGuard_(() => {
      siacWorkspaceDrivePrivateFolder_(config.evidenceFolderId, ownerEmail);
      siacWorkspaceDrivePrivateFolder_(config.docsFolderId, ownerEmail);
    });
  }
  const scopeFor = store => {
    const scope = scopes.get(store);
    if (!scope) siacGmailDeny_();
    return scope;
  };
  const registry = siacGmailRegistry_({
    ownerEmail, now, random, digest,
    requireEditor(store, action) {
      if (scopeFor(store).editorAction !== action) siacGmailDeny_();
      editor(action === 'bootstrapBind' ? 'enabled' : null);
    },
    read(store) {
      const scope = scopeFor(store);
      if (!scope.rows) scope.rows = db.read();
      return scope.rows;
    },
    append(store, ordinal, event) {
      const scope = scopeFor(store);
      if (scope.readOnlyRegistry) siacGmailDeny_();
      scope.guard();
      try {
        db.append(ordinal, event);
      } finally {
        // No callback can keep authorizing against a cached pre-write view
        // after catching an ambiguous provider error.
        scope.rows = null;
      }
    },
  });

  const journalTag = (ordinal, event) => mac('journal-event', JSON.stringify([ordinal, siacEventToRow_(event)]));
  const loadJournal = () => siacWorkspaceLoadJournal_(siacWorkspaceJournalConfig_(config), false);

  function recover(events, setupAllowed = false) {
    const pending = fence.pending();
    if (!pending) return false;
    if (pending.kind === 'registry') {
      if (!db.confirm(pending)) siacGmailDeny_();
      return true;
    }
    let actual;
    if (pending.kind === 'journal') {
      const list = events ?? loadJournal().events;
      if (pending.ordinal < 1 || list.length !== pending.ordinal) siacGmailDeny_();
      actual = journalTag(pending.ordinal, list[pending.ordinal - 1]);
    } else if (setupAllowed && pending.ordinal === 0) {
      actual = setupObservedTag(pending.kind, true);
    }
    if (!siacGmailEqual_(pending.tag, actual)) siacGmailDeny_();
    if (pending.kind !== 'journal') advanceInstall(pending.kind, actual);
    fence.confirm(pending);
    return true;
  }

  function withStore(guard, work, options = {}) {
    guard();
    recover(options.events);
    const scope = { ...options, guard };
    let open = true;
    const store = siacGmailRuntimeStore_(properties, crypto, now, () => { if (!open) siacGmailDeny_(); });
    scopes.set(store, scope);
    try {
      // Authenticate the durable roster before any user-supplied operation.
      scope.rows = db.read();
      if (scope.rows.length >= SIAC_GMAIL_REGISTRY_CAP_ && !options.allowFullRead) siacGmailDeny_();
      guard();
      const value = work(store);
      if (value && typeof value.then === 'function') {
        Promise.resolve(value).catch(() => {});
        siacGmailDeny_();
      }
      if (fence.pending() !== null) siacGmailDeny_();
      guard();
      return value;
    } finally {
      open = false;
      scopes.delete(store);
    }
  }

  function transaction(work) {
    requireConfig();
    workbook(); // Drive ACL requests are always outside ScriptLock.
    return siacWorkspaceWithLock_(() => withStore(requireConfig, work));
  }
  function journalTransaction(work) {
    requireConfig();
    workbook();
    const output = siacWorkspaceSheetsTransaction_(config, (events, stage) => {
      const ordinal = events.length + 1;
      let open = true, attempted = false, failed = false, tag;
      const result = withStore(requireConfig, store => {
        try {
          return work(events, event => {
            if (!open) siacGmailDeny_();
            if (attempted) {
              failed = true;
              siacGmailDeny_();
            }
            attempted = true;
            // Stage and fingerprint the same snapshot, not a mutable caller
            // object or property getters that could encode a different event.
            try {
              const stable = siacEventFromRow_(siacEventToRow_(event));
              const expected = journalTag(ordinal, stable);
              stage(stable); // V4 validates replay/capacity before saving intent.
              tag = expected;
            } catch (error) {
              failed = true;
              throw error;
            }
          }, store);
        } finally {
          open = false;
        }
      }, { events, readOnlyRegistry: true });
      if (failed) siacGmailDeny_();
      if (tag !== undefined) {
        requireConfig();
        fence.begin({ kind: 'journal', ordinal, tag });
        // V4 owns the lock until batch completion. Leave this marker until
        // the next locked read confirms that exact ordinal and event.
      }
      return result;
    });
    // The provider call may outlive a manual pause/config change. Never turn
    // a durable write into a second write to obtain a client acknowledgement.
    requireConfig();
    return output;
  }
  const auth = siacGmailAuth_({ config: settings.oauth, now, random, digest, transaction,
    fetch: (url, options) => UrlFetchApp.fetch(url, options),
    admission: registry.admission, observe: registry.observe, principal: registry.principal });

  function editorTransaction(mode, options, work) {
    const guard = () => { editor(mode); requireReady(); };
    guard();
    workbook();
    return siacWorkspaceWithLock_(() => withStore(guard, work, options));
  }
  function editorInput(input, slot, fields, optional = []) {
    let command = input;
    if (command === undefined) {
      const raw = properties.getProperty(`SIAC_GMAIL_${slot}_JSON`);
      if (typeof raw !== 'string' || raw.length > 2048) siacGmailDeny_();
      command = siacGmailJson_(raw);
    }
    const allowed = [...fields, ...optional.filter(field => siacGmailOwn_(command ?? {}, field))];
    if (!siacGmailFields_(command, allowed)) siacGmailDeny_();
    return command;
  }
  const exactBindFields = ['requestId', 'principalId', 'sub'];
  function bootstrap(action, input) {
    const commands = {
      bootstrapInvite: ['BOOTSTRAP_INVITE', ['requestId', 'email']],
      bootstrapBind: ['BOOTSTRAP_BIND', exactBindFields],
      bootstrapCancel: ['BOOTSTRAP_CANCEL', ['requestId', 'principalId']],
      recoverAdminAdmission: ['RECOVER_ADMIN_ADMISSION', exactBindFields, ['replacesRequestId']],
    };
    if (!siacGmailOwn_(commands, action)) siacGmailDeny_();
    return editorTransaction(action === 'bootstrapBind' ? 'enabled' : null, { editorAction: action },
      store => registry.mutate(store, { editor: true }, { action, ...editorInput(input, ...commands[action]) }));
  }
  function bootstrapReceipt(input) {
    return editorTransaction(null, { readOnlyRegistry: true, allowFullRead: true }, store => {
      const { requestId, principalId, sub } = editorInput(input, 'BOOTSTRAP_BIND', exactBindFields);
      const view = registry.state(store);
      const receipt = view.receipts.get(requestId);
      if (!view.bootstrapped || receipt?.actor !== 'editor' || receipt.action !== 'bootstrapBind' ||
          receipt.input.principalId !== principalId || receipt.input.sub !== sub) return null;
      return { requestId, action: receipt.action, principalId, ordinal: receipt.ordinal, replayed: true };
    });
  }
  function candidate() {
    return editorTransaction('enabled', {}, store => {
      const view = registry.state(store);
      if (view.bootstrapped) siacGmailDeny_();
      const p = view.principals.get(view.candidate);
      return p ? { principalId: p.id, email: p.email, observation: p.observation } : null;
    });
  }

  const sheets = () => Sheets.Spreadsheets.get(spreadsheetId, { fields: 'sheets(properties(sheetId,title,sheetType))' })
    .sheets.map(sheet => sheet.properties);
  const managed = () => [[SIAC_SHEET_NAME_], [SIAC_WORKSPACE_EVENTS_TAB_, SIAC_WORKSPACE_HEAD_TAB_],
    [SIAC_WORKSPACE_DRIVE_CLAIMS_TAB_], [SIAC_GMAIL_REGISTRY_TAB_]];
  function installation(allowMissing = false) {
    const manifest = install.get();
    if (manifest === null && allowMissing) return null;
    if (!siacGmailFields_(manifest, ['version', 'custodyTag', 'steps']) || manifest.version !== 1 ||
        !siacGmailEqual_(manifest.custodyTag, custodyTag) || !Array.isArray(manifest.steps) ||
        manifest.steps.length > setupKinds.length || !manifest.steps.every(siacGmailValue32_)) siacGmailDeny_();
    return manifest;
  }
  function advanceInstall(kind, tag) {
    const manifest = installation(), step = setupKinds.indexOf(kind);
    if (step < 0 || !siacGmailValue32_(tag) || step > manifest.steps.length) siacGmailDeny_();
    if (step < manifest.steps.length) {
      if (!siacGmailEqual_(manifest.steps[step], tag)) siacGmailDeny_();
      return;
    }
    // Advance under the same lock, before removing an acknowledged write's
    // marker, so a crash cannot lose the proof of provenance for this phase.
    install.set({ ...manifest, steps: [...manifest.steps, tag] });
  }
  function selectSheetId(tabs, start, step) {
    const used = new Set(tabs.map(s => s.sheetId));
    let id = start;
    while (used.has(id)) id += step;
    return id;
  }
  function legacy(tabs = sheets()) {
    const tab = tabs.find(s => s.title === SIAC_SHEET_NAME_);
    if (!tab) return null;
    const handle = SpreadsheetApp.openById(spreadsheetId).getSheetByName(SIAC_SHEET_NAME_);
    if (tab.sheetType !== 'GRID' || !handle || handle.getSheetId() !== tab.sheetId || handle.getLastRow() !== 0) {
      siacGmailDeny_();
    }
    return tab.sheetId;
  }
  const setupTag = (kind, ids) => mac(kind, JSON.stringify(ids));
  const claims = () => siacWorkspaceDriveClaims_(siacWorkspaceDriveScope_(config)).snapshot();
  function setupObservedTag(kind, initial = false) {
    switch (kind) {
      case 'setup-legacy': {
        const id = legacy();
        return id === null ? null : setupTag(kind, [id]);
      }
      case 'setup-journal': {
        const { head } = loadJournal();
        return (!initial || head.count === 0) && head.baseCount === 0 ?
          setupTag(kind, [head.legacyId, head.tailId, head.headId]) : null;
      }
      case 'setup-claims': {
        const state = claims();
        return (!initial || state.byStorage.size === 0) ? setupTag(kind, [state.sheetId]) : null;
      }
      case 'setup-registry': {
        const state = db.status();
        return (!initial || state.ordinal === 0) ? setupTag(kind, [state.sheetId]) : null;
      }
      default: return null;
    }
  }
  const setupPlan = (kind, ids) => fence.begin({ kind, ordinal: 0, tag: setupTag(kind, ids) });
  function setupBatch(kind, adapter, intendedIds) {
    editor('paused');
    privateCustody();
    // Both base adapters own ScriptLock and run this callback immediately
    // before the initial, potentially ambiguous provider batch.
    adapter(config, () => {
      editor('paused');
      if (installation().steps.length !== setupKinds.indexOf(kind)) siacGmailDeny_();
      setupPlan(kind, intendedIds(sheets()));
    });
    return siacWorkspaceWithLock_(() => {
      editor('paused');
      recover(undefined, true);
      const step = installation().steps.length;
      if (step <= setupKinds.indexOf(kind)) siacGmailDeny_();
      return step;
    });
  }

  function createInstallManifest(tabs) {
    if (tabs.some(tab => managed().flat().includes(tab.title)) || ready.get() !== null ||
        fence.pending() !== null || properties.getProperty(SIAC_GMAIL_REGISTRY_ANCHOR_) !== null) siacGmailDeny_();
    const { developerMetadata = [] } = Sheets.Spreadsheets.get(spreadsheetId, {
      fields: 'developerMetadata(metadataId,metadataKey)',
    });
    if (developerMetadata.some(({ metadataId, metadataKey }) =>
      [SIAC_GMAIL_REGISTRY_META_KEY_, SIAC_WORKSPACE_METADATA_KEY_, SIAC_WORKSPACE_DRIVE_SLOT_KEY_].includes(metadataKey) ||
      (metadataId >= SIAC_GMAIL_REGISTRY_META_BASE_ && metadataId <= SIAC_GMAIL_REGISTRY_META_BASE_ + SIAC_GMAIL_REGISTRY_CAP_) ||
      (metadataId >= SIAC_WORKSPACE_METADATA_BASE_ && metadataId <= SIAC_WORKSPACE_METADATA_BASE_ + SIAC_WORKSPACE_EVENT_CAPACITY_) ||
      (metadataId >= SIAC_WORKSPACE_DRIVE_SLOT_BASE_ && metadataId < SIAC_WORKSPACE_DRIVE_SLOT_BASE_ + SIAC_WORKSPACE_DRIVE_CLAIM_CAP_))) {
      siacGmailDeny_();
    }
    editor('paused');
    install.set({ version: 1, custodyTag, steps: [] });
  }

  function verifyInstall() {
    const manifest = installation(), tabs = sheets();
    for (const [step, titles] of managed().entries()) {
      const matches = tabs.filter(tab => titles.includes(tab.title)).length;
      if (step < manifest.steps.length) {
        if (matches !== titles.length || !siacGmailEqual_(manifest.steps[step], setupObservedTag(setupKinds[step]))) {
          siacGmailDeny_();
        }
      } else if (matches !== 0) {
        // Registry genesis uses its signed external anchor as the proof if
        // the process stopped just after the registry cleared its marker.
        if (setupKinds[step] !== 'setup-registry' || step !== manifest.steps.length || matches !== 1) siacGmailDeny_();
        advanceInstall('setup-registry', setupObservedTag('setup-registry', true));
      }
    }
    return installation().steps.length;
  }

  function initialize() {
    editor('paused');
    privateCustody();
    let phase = siacWorkspaceWithLock_(() => {
      editor('paused');
      if (installation(true) === null) createInstallManifest(sheets());
      recover(undefined, true);
      const phase = verifyInstall();
      if (ready.get() !== null) {
        requireReady();
        return phase;
      }
      if (phase > 0) return phase;
      const tabs = sheets();
      const sheetId = selectSheetId(tabs, 2020000000, -1);
      editor('paused');
      setupPlan('setup-legacy', [sheetId]);
      try {
        Sheets.Spreadsheets.batchUpdate({ requests: [
          { addSheet: { properties: { title: SIAC_SHEET_NAME_, sheetId } } },
        ] }, spreadsheetId);
      } catch (_) { /* Read the exact intended sheet and empty prefix, not a second create. */ }
      editor('paused');
      recover(undefined, true);
      return installation().steps.length;
    });
    if (phase === 1) {
      phase = setupBatch('setup-journal', siacWorkspaceInitializeJournal_, tabs => {
        const legacyId = legacy(tabs), tailId = selectSheetId(tabs, 1, 1);
        if (legacyId === null) siacGmailDeny_();
        return [legacyId, tailId, selectSheetId([...tabs, { sheetId: tailId }], 1, 1)];
      });
    }
    if (phase === 2) {
      setupBatch('setup-claims', siacWorkspaceDriveSetupClaims_, tabs => [selectSheetId(tabs, 2040000000, -1)]);
    }
    privateCustody();
    siacWorkspaceWithLock_(() => {
      editor('paused');
      recover(undefined, true);
      if (verifyInstall() === 3) {
        if (loadJournal().head.count !== 0 || claims().byStorage.size !== 0) siacGmailDeny_();
        editor('paused');
        db.initialize();
        editor('paused');
        advanceInstall('setup-registry', setupObservedTag('setup-registry', true));
      }
      if (installation().steps.length !== setupKinds.length) siacGmailDeny_();
      editor('paused');
      if (ready.get() === null) ready.set({ version: 1, custodyTag });
      requireReady();
    });
    return { status: 'initialized' };
  }
  function reconcile() {
    editor('paused');
    privateCustody();
    return siacWorkspaceWithLock_(() => {
      editor('paused');
      installation();
      return { status: recover(undefined, true) ? 'confirmed' : 'clear' };
    });
  }

  return {
    runtime: Object.freeze({ requireConfig, config, requirePrivateCustody() {
      requireConfig();
      privateCustody();
      return requireConfig();
    }, auth, registry, transaction, journalTransaction }),
    initialize, bootstrap, candidate, bootstrapReceipt, reconcile,
  };
}
