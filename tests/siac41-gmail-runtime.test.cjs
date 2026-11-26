const assert = require('node:assert/strict');
const { createHash, createHmac, generateKeyPairSync, sign } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const plain = value => JSON.parse(JSON.stringify(value));
const owner = 'pilot.owner@gmail.com';
const denied = /GMAIL_AUTH_DENIED/;

function syntheticRuntime() {
  const props = new Map(Object.entries({
    SIAC_GMAIL_ENABLED: 'false',
    SIAC_GMAIL_SETUP_ENABLED: 'true',
    SIAC_GMAIL_OWNER_EMAIL: owner,
    SIAC_GMAIL_SPREADSHEET_ID: 'privateWorkbookSynthetic',
    SIAC_GMAIL_JOURNAL_ID: 'protectedJournalSynthetic',
    SIAC_GMAIL_EVIDENCE_FOLDER_ID: 'privateEvidenceSynthetic',
    SIAC_GMAIL_DOCS_FOLDER_ID: 'privateDocsSynthetic',
    SIAC_GMAIL_SECRET: '15'.repeat(32),
    SIAC_GMAIL_OAUTH_CLIENT_ID: 'sample.apps.googleusercontent.com',
    SIAC_GMAIL_OAUTH_CLIENT_SECRET: 'only-a-test-secret',
    SIAC_GMAIL_OAUTH_REDIRECT_URI: 'https://script.google.com/macros/s/sample/exec',
    SIAC_GMAIL_POLICY_JSON: '{"separateDuties":true,"allowCoassignment":false,"requiredSectionIds":[]}',
  }));
  const state = { active: owner, effective: owner, locked: false, writes: 0, sheets: [], metadata: [], now: Date.now(),
    ACL: new Map(), late: null, failNext: null };
  let serial = 0;
  const keys = key => props.get(`SIAC_GMAIL_${key}`);
  const properties = {
    getProperty: key => props.get(key) ?? null,
    getProperties: () => Object.fromEntries(props),
    setProperty: (key, value) => { assert.ok(state.locked); props.set(key, value); },
    deleteProperty: key => { assert.ok(state.locked); props.delete(key); },
  };
  function write(batch) {
    const sheets = plain(state.sheets), metadata = plain(state.metadata);
    for (const r of batch) {
      if (r.addSheet) {
        const properties = r.addSheet.properties;
        if (sheets.some(s => s.properties.title === properties.title || s.properties.sheetId === properties.sheetId)) {
          throw new Error('duplicate sheet');
        }
        sheets.push({ properties: { sheetType: 'GRID', gridProperties: { rowCount: 1000, columnCount: 26 },
          ...properties }, data: [{ rowData: [] }] });
      } else if (r.createDeveloperMetadata) {
        const marker = r.createDeveloperMetadata.developerMetadata;
        if (metadata.some(m => m.metadataId === marker.metadataId)) throw new Error('duplicate fence');
        metadata.push(marker);
      } else if (r.updateCells) {
        const { start, rows } = r.updateCells;
        const grid = sheets.find(s => s.properties.sheetId === start.sheetId).data[0].rowData;
        for (let i = 0; i < rows.length; i++) {
          while (grid.length <= start.rowIndex + i) grid.push({ values: [] });
          grid[start.rowIndex + i].values.splice(start.columnIndex, rows[i].values.length, ...rows[i].values);
        }
      } else if (r.addProtectedRange) {
        const protection = r.addProtectedRange.protectedRange;
        sheets.find(s => s.properties.sheetId === protection.range.sheetId).protectedRanges = [protection];
      } else {
        throw new Error('unexpected request');
      }
    }
    state.sheets = sheets;
    state.metadata = metadata;
  }
  const issuer = 'https://accounts.google.com';
  const context = vm.createContext({
    Date: class extends Date { static now() { return state.now; } },
    UrlFetchApp: { fetch(url, options) {
      assert.equal(state.locked, false, 'OAuth bajo lock');
      assert.equal(options.followRedirects, false);
      assert.equal(options.validateHttpsCertificates, true);
      const body = JSON.stringify(state.fetch(url, options));
      return { getResponseCode: () => 200, getContent: () => Array.from(Buffer.from(body)), getContentText: () => body };
    } },
    PropertiesService: { getScriptProperties: () => properties },
    LockService: { getScriptLock: () => ({
      tryLock: () => { assert.equal(state.locked, false, 'nested lock'); state.locked = true; return true; },
      releaseLock: () => { assert.equal(state.locked, true); state.locked = false; },
    }) },
    Session: {
      getActiveUser: () => ({ getEmail: () => state.active }),
      getEffectiveUser: () => ({ getEmail: () => state.effective }),
    },
    Drive: {
      Files: {
        get(id) {
          assert.equal(state.locked, false, 'Drive bajo lock');
          assert.ok([keys('SPREADSHEET_ID'), keys('EVIDENCE_FOLDER_ID'), keys('DOCS_FOLDER_ID')].includes(id));
          const type = id === keys('SPREADSHEET_ID') ? 'spreadsheet' : 'folder';
          return { id, mimeType: `application/vnd.google-apps.${type}`, ownedByMe: true, shared: false,
            trashed: false, owners: [{ emailAddress: owner, permissionId: 'owner-permission' }] };
        },
      },
      Permissions: { list(id, options) {
        assert.equal(state.locked, false, 'ACL bajo lock');
        assert.equal(options.includePermissionsForView, 'published');
        return { permissions: [{ id: 'owner-permission', emailAddress: owner, role: 'owner', type: 'user' },
          ...state.ACL.get(id) || []] };
      } },
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA-256' }, Charset: { UTF_8: 'UTF-8' },
      computeDigest: (_, value) => Array.from(createHash('sha256').update(value).digest()),
      computeHmacSha256Signature: (bytes, key) =>
        Array.from(createHmac('sha256', Buffer.from(key)).update(Buffer.from(bytes)).digest()),
      base64EncodeWebSafe: bytes => Buffer.from(bytes).toString('base64url'),
      newBlob: value => ({ getBytes: () => Array.from(Buffer.from(value)) }),
      getUuid: () => `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`,
    },
    Sheets: { Spreadsheets: {
      get(id, { ranges } = {}) {
        assert.ok(state.locked);
        assert.equal(id, keys('SPREADSHEET_ID'));
        const all = { sheets: ranges
          ? ranges.map(range => state.sheets.find(s => s.properties.title === range.split('!')[0])).filter(Boolean)
          : state.sheets.map(s => ({ properties: s.properties })), developerMetadata: state.metadata };
        return plain(all);
      },
      batchUpdate({ requests }, id) {
        assert.ok(state.locked);
        assert.equal(id, keys('SPREADSHEET_ID'));
        state.writes++;
        const fail = state.failNext;
        state.failNext = null;
        if (fail === 'late') {
          state.late = plain(requests);
          throw new Error('synthetic delayed write');
        }
        write(plain(requests));
        state.onBatch?.(plain(requests));
        if (fail === 'committed') throw new Error('synthetic lost response');
        return { replies: requests.map(() => ({})) };
      },
    } },
    SpreadsheetApp: {
      openById: () => ({ getSheetByName: title => {
        const sheet = state.sheets.find(s => s.properties.title === title);
        return sheet && { getSheetId: () => sheet.properties.sheetId, getLastRow: () => sheet.data[0].rowData.length,
          getLastColumn: () => Math.max(0, ...sheet.data[0].rowData.map(row => row.values.length)) };
      } }),
    },
  });
  for (const name of ['Validation', 'Domain', 'Journal', 'Workflow', 'Sheets', 'DriveEvidence',
    'WorkspaceSheets', 'WorkspaceDrive', 'WorkspaceDriveClaims']) {
    const path = join(__dirname, '../src', `${name}.gs`);
    vm.runInContext(readFileSync(path, 'utf8'), context, { filename: path });
  }
  for (const name of ['GmailOidc', 'GmailAuth', 'GmailRegistry', 'GmailRegistrySheets', 'GmailRuntime']) {
    const path = join(__dirname, '../profiles/gmail/src', `${name}.gs`);
    if (existsSync(path)) vm.runInContext(readFileSync(path, 'utf8'), context, { filename: path });
  }
  assert.equal(typeof context.siacGmailRuntime_, 'function', 'falta runtime');
  const initialize = () => context.siacGmailInitializeFromEditor_();
  const runtime = () => context.siacGmailRuntime_();
  const enable = () => props.set('SIAC_GMAIL_ENABLED', 'true');
  const invite = () => context.siacGmailBootstrapInviteFromEditor_({ requestId: 'bootstrap-1', email: 'admin@gmail.com' });
  const verifiedAdmin = { issuer, sub: 'admin-sub', email: 'admin@gmail.com' };
  const bind = principalId => context.siacGmailBootstrapBindFromEditor_({ requestId: 'bootstrap-2',
    principalId, sub: 'admin-sub' });
  const observe = (rt, identity = verifiedAdmin) => rt.transaction(store => rt.registry.observe(store, identity));
  return { context, props, state, initialize, runtime, enable, invite, bind, observe,
    finishLate: () => write(state.late) };
}

test('la inicialización fail-closed verifica propietario activo y efectivo, pausa y ACL incluso publicación', () => {
  const h = syntheticRuntime();
  h.state.active = 'pilotowner@gmail.com';
  assert.throws(h.initialize, denied);
  h.state.active = owner;
  h.state.effective = 'notcustodian@gmail.com';
  assert.throws(h.initialize, denied);
  h.state.effective = owner;
  h.state.ACL.set('privateDocsSynthetic', [{ id: 'public', type: 'anyone', role: 'reader', view: 'published' }]);
  assert.throws(h.initialize, denied);
  assert.equal(h.state.writes, 0);
  h.state.ACL.clear();
  assert.equal(h.initialize().status, 'initialized');
  assert.equal(h.initialize().status, 'initialized');
  assert.deepEqual(h.state.sheets.map(s => s.properties.title),
    ['SIAC_EVENTS', 'SIAC_EVENTS_V4', 'SIAC_V4_HEAD', 'SIAC_DRIVE_CLAIMS', 'SIAC_GMAIL_REGISTRY']);
  h.enable();
  assert.throws(h.initialize, denied);
  const rt = h.runtime();
  assert.equal(rt.config.docsExport, false);
  h.state.ACL.set('privateWorkbookSynthetic', [{ id: 'public', type: 'anyone', role: 'reader', view: 'published' }]);
  assert.throws(() => rt.transaction(() => null), denied);
});

test('el arranque usa dos comandos editor-only separados por una observación con el perfil habilitado', () => {
  const h = syntheticRuntime();
  h.initialize();
  const candidate = h.invite();
  assert.ok(candidate.admissionCode);
  assert.throws(() => h.bind(candidate.principalId), denied);
  h.enable();
  const rt = h.runtime();
  assert.throws(() => h.bind(candidate.principalId), denied);
  assert.equal(h.observe(rt), null);
  assert.equal(h.bind(candidate.principalId).principalId, candidate.principalId);
  assert.throws(h.invite, denied);
  const p = h.observe(rt);
  assert.equal(p.id, candidate.principalId);
  assert.deepEqual(plain(p.grants), [{ role: 'admin' }]);
  assert.equal(rt.auth.session(candidate.admissionCode), null);
  h.state.active = 'admin@gmail.com';
  assert.equal(h.observe(rt).id, candidate.principalId);
});

test('el editor puede ejecutar invitación y bind sin parámetros usando sólo entradas de configuración', () => {
  const h = syntheticRuntime();
  h.initialize();
  h.props.set('SIAC_GMAIL_BOOTSTRAP_INVITE_JSON', '{"requestId":"invite-editor","email":"admin@gmail.com"}');
  const { principalId, admissionCode } = h.context.siacGmailBootstrapInviteFromEditor_();
  assert.ok(admissionCode);
  assert.ok(!JSON.stringify([...h.props.values()]).includes(admissionCode));
  h.enable();
  const rt = h.runtime();
  h.observe(rt);
  h.props.set('SIAC_GMAIL_BOOTSTRAP_BIND_JSON', JSON.stringify({ requestId: 'bind-editor',
    principalId, sub: 'admin-sub' }));
  assert.equal(h.context.siacGmailBootstrapBindFromEditor_().principalId, principalId);
});

test('un store es efímero, limitado a su lock y espacio de auth, y la configuración cambia en fail-closed', () => {
  const h = syntheticRuntime();
  h.initialize();
  h.enable();
  const rt = h.runtime();
  let held;
  rt.transaction(store => {
    held = store;
    const key = `gmail:auth:session:${'A'.repeat(43)}`;
    const expiresAt = h.state.now + 120000;
    store.set(key, { principalId: 'synthetic', epoch: 1, expiresAt }, expiresAt);
    assert.equal(store.get(key).principalId, 'synthetic');
    assert.throws(() => store.set('SIAC_GMAIL_WRITE_FENCE', {}, expiresAt), denied);
  });
  assert.throws(() => held.get(`gmail:auth:session:${'A'.repeat(43)}`), denied);
  h.props.set('SIAC_GMAIL_ENABLED', 'false');
  assert.throws(() => rt.transaction(() => null), denied);
});

test('un setup tardío no reintenta a ciegas; reanuda sólo tras leer la pestaña exacta', () => {
  const h = syntheticRuntime();
  h.state.failNext = 'late';
  assert.throws(h.initialize, denied);
  const attempts = h.state.writes;
  assert.throws(h.initialize, denied);
  assert.equal(h.state.writes, attempts);
  h.finishLate();
  assert.equal(h.initialize().status, 'initialized');
});

test('el manifiesto de instalación precede al primer batch y liga las carpetas incluso sin READY', () => {
  const h = syntheticRuntime();
  const manifestsSeen = [];
  h.state.onBatch = () => manifestsSeen.push(h.props.has('SIAC_GMAIL_INSTALL_MANIFEST'));
  h.initialize();
  assert.deepEqual(manifestsSeen, [true, true, true, true]);
  h.props.delete('SIAC_GMAIL_READY');
  h.props.set('SIAC_GMAIL_DOCS_FOLDER_ID', 'differentPrivateDocsSynthetic');
  const writes = h.state.writes;
  const settings = [...h.props];
  assert.throws(h.initialize, denied);
  assert.deepEqual([...h.props], settings);
  assert.equal(h.state.writes, writes);
});

test('cambiar la configuración durante el batch de génesis no publica READY ni duplica la hoja al recuperar', () => {
  const h = syntheticRuntime();
  h.state.onBatch = batch => {
    if (batch.some(r => r.addSheet?.properties.title === 'SIAC_GMAIL_REGISTRY')) h.enable();
  };
  assert.throws(h.initialize, denied);
  assert.equal(h.props.has('SIAC_GMAIL_READY'), false);
  h.props.set('SIAC_GMAIL_ENABLED', 'false');
  h.state.onBatch = undefined;
  const writes = h.state.writes;
  assert.equal(h.initialize().status, 'initialized');
  assert.equal(h.state.writes, writes);
});

test('sin manifiesto no se adopta una pestaña preexistente, incluso SIAC_EVENTS vacía', () => {
  const h = syntheticRuntime();
  h.state.sheets.push({ properties: { sheetId: 17, title: 'SIAC_EVENTS', sheetType: 'GRID',
    gridProperties: { rowCount: 1000, columnCount: 26 } }, data: [{ rowData: [] }] });
  const settings = [...h.props];
  assert.throws(h.initialize, denied);
  assert.equal(h.state.writes, 0);
  assert.deepEqual([...h.props], settings);
});

test('un setup pierde el acuse V4 y no avanza fases hasta reconocer exactamente el lote', () => {
  const h = syntheticRuntime();
  h.state.onBatch = batch => {
    if (batch.some(r => r.addSheet?.properties.title === 'SIAC_EVENTS')) h.state.failNext = 'late';
  };
  assert.throws(h.initialize, denied);
  assert.deepEqual(h.state.sheets.map(s => s.properties.title), ['SIAC_EVENTS']);
  const count = h.state.writes;
  assert.throws(h.initialize, denied);
  assert.equal(h.state.writes, count);
  h.finishLate();
  assert.equal(h.initialize().status, 'initialized');
  h.props.delete('SIAC_GMAIL_READY');
  const after = h.state.writes;
  assert.equal(h.initialize().status, 'initialized');
  assert.equal(h.state.writes, after);
});

const createProgram = variant => ({ v: 1, id: 'journal-event-1', at: '2026-11-20T12:00:00.000Z',
  actor: { email: 'history@actors.siac.invalid', role: 'coordinator' }, action: 'createProgram',
  data: { id: 'program-synthetic', name: variant } });

test('el puente comparte lock y una escritura tardía bloquea OAuth y el diario hasta constatar el evento exacto', () => {
  const h = syntheticRuntime();
  h.initialize();
  h.enable();
  const rt = h.runtime();
  h.state.failNext = 'late';
  assert.throws(() => rt.journalTransaction((events, append, store) => {
    assert.equal(events.length, 0);
    assert.ok(h.state.locked);
    assert.equal(rt.registry.state(store).principals.size, 0);
    assert.equal(rt.auth.session('A'.repeat(43), store), null);
    append(createProgram('Programa sintético'));
  }));
  const attempts = h.state.writes;
  assert.throws(() => rt.transaction(() => 'no debe entregarse'), denied);
  assert.throws(() => rt.journalTransaction(() => 'no debe entregarse'), denied);
  assert.equal(h.state.writes, attempts);
  h.finishLate();
  assert.equal(rt.journalTransaction(events => events[0].data.name), 'Programa sintético');
  assert.equal(rt.transaction(() => 'ok'), 'ok');
});

test('capturar un append incierto del padrón no devuelve su proyección cacheada ni un acuse de éxito', () => {
  const h = syntheticRuntime();
  h.initialize();
  const { principalId } = h.invite();
  h.enable();
  const rt = h.runtime();
  h.observe(rt);
  h.bind(principalId);
  h.state.failNext = 'late';
  assert.throws(() => rt.transaction(store => {
    const admin = rt.registry.principal(store, principalId);
    assert.throws(() => rt.registry.mutate(store, admin, { requestId: 'registry-uncertain',
      action: 'preregister', email: 'participant@gmail.com' }), denied);
    assert.throws(() => rt.registry.principal(store, principalId), denied);
    return 'no debe entregarse';
  }), denied);
  assert.throws(() => rt.journalTransaction(() => 'no debe entregarse'), denied);
  h.finishLate();
  assert.equal(rt.transaction(store => rt.registry.state(store).principals.size), 2);
});

test('un evento válido con el mismo ID y ordinal pero distinto contenido no confirma el lote pendiente', () => {
  const h = syntheticRuntime();
  h.initialize();
  h.enable();
  const rt = h.runtime();
  h.state.failNext = 'late';
  assert.throws(() => rt.journalTransaction((_, append) => append(createProgram('intención exacta'))));
  // Simula un escritor manual ajeno al modelo: nueva cadena V4 válida, mismo ID.
  h.context.siacWorkspaceSheetsTransaction_(rt.config, (_, append) => append(createProgram('otro contenido')));
  assert.throws(() => rt.journalTransaction(() => 'no debe entregarse'), denied);
  assert.throws(() => rt.transaction(() => 'no debe entregarse'), denied);
});

test('una segunda llamada a append capturada por el consumidor aborta sin dejar marca', () => {
  const h = syntheticRuntime();
  h.initialize();
  h.enable();
  const rt = h.runtime();
  const priorWrites = h.state.writes;
  assert.throws(() => rt.journalTransaction((_, append) => {
    const event = createProgram('único evento');
    append(event);
    assert.throws(() => append(event));
  }));
  assert.equal(h.state.writes, priorWrites);
  assert.equal(rt.journalTransaction(events => events.length), 0);
});

test('una primera llamada staging inválida capturada por el consumidor tampoco puede devolver éxito', () => {
  const h = syntheticRuntime();
  h.initialize();
  h.enable();
  const rt = h.runtime();
  const prior = h.state.writes;
  assert.throws(() => rt.journalTransaction((_, append) => {
    assert.throws(() => append({ ...createProgram(''), action: 'inexistente' }));
    return 'éxito falso';
  }), denied);
  assert.equal(h.state.writes, prior);
  assert.equal(rt.journalTransaction(events => events.length), 0);
});

test('pausa o cambio de configuración durante batch niegan la salida pero no deshacen ni reescriben el evento', () => {
  for (const [key, value] of [['ENABLED', 'false'], ['EVENT_CAPACITY', '1000']]) {
    const h = syntheticRuntime();
    h.initialize();
    h.enable();
    const rt = h.runtime();
    h.state.onBatch = () => h.props.set(`SIAC_GMAIL_${key}`, value);
    assert.throws(() => rt.journalTransaction((_, append) => {
      append(createProgram('se escribió una vez'));
      return 'éxito consumidor';
    }), denied);
    assert.ok(h.props.has('SIAC_GMAIL_WRITE_FENCE'));
    const writes = h.state.writes;
    h.state.onBatch = undefined;
    h.enable();
    assert.equal(h.runtime().journalTransaction(events => events[0].data.name), 'se escribió una vez');
    assert.equal(h.state.writes, writes);
    assert.equal(h.props.has('SIAC_GMAIL_WRITE_FENCE'), false);
  }
});

test('un cambio en el folder configurado después de setup no vuelve a aceptar la marca de instalación', () => {
  const h = syntheticRuntime();
  h.initialize();
  h.enable();
  h.props.set('SIAC_GMAIL_DOCS_FOLDER_ID', 'differentDocFolderSynthetic');
  assert.throws(() => h.runtime().requireConfig(), denied);
});

test('el store reserva 24 artefactos y una cuota por cada uno de 16 usuarios sin expulsar vigentes', () => {
  const h = syntheticRuntime();
  h.initialize();
  h.enable();
  const rt = h.runtime();
  const key = (kind, number) => `gmail:auth:${kind}:${createHash('sha256').update(String(number)).digest('base64url')}`;
  const expiresAt = h.state.now + 100;
  rt.transaction(store => {
    for (let user = 0; user < 16; user++) {
      for (let n = 0; n < 24; n++) {
        const kind = ['session', 'state', 'handoff'][n % 3];
        store.set(key(kind, user * 24 + n), { expiresAt, n }, expiresAt);
      }
    }
    for (let user = 0; user < 16; user++) store.set(key('begin-quota', user), [h.state.now], expiresAt);
    assert.throws(() => store.set(key('session', 384), { expiresAt }, expiresAt), denied);
    assert.throws(() => store.set(key('begin-quota', 16), [h.state.now], expiresAt), denied);
    assert.equal(store.get(key('session', 0)).n, 0);
  });
  assert.equal([...h.props.keys()].filter(k => k.startsWith('SIAC_GMAIL_AUTH_V1_')).length, 400);
  assert.ok([...h.props].reduce((sum, [k, v]) => sum + Buffer.byteLength(k) + Buffer.byteLength(v), 0) < 500000);
  h.state.now = expiresAt;
  rt.transaction(store => {
    assert.equal(store.get(key('session', 0)), null);
    const next = h.state.now + 100;
    store.set(key('session', 384), { expiresAt: next }, next);
    assert.equal(store.get(key('session', 384)).expiresAt, next);
  });
  assert.equal([...h.props.keys()].filter(k => k.startsWith('SIAC_GMAIL_AUTH_V1_')).length, 1);
});

function syntheticOidc(h) {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'synthetic', use: 'sig', alg: 'RS256' };
  const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return (rt, email, sub, admissionCode) => {
    const proof = createHash('sha256').update('synthetic-tab').digest('base64url');
    const challenge = createHash('sha256').update(proof).digest('base64url');
    const { authorizationUrl } = rt.auth.begin({ challenge, admissionCode });
    const params = new URL(authorizationUrl).searchParams;
    const now = Math.floor(h.state.now / 1000);
    const input = `${b64({ alg: 'RS256', kid: jwk.kid })}.${b64({
      iss: 'https://accounts.google.com', sub, email, email_verified: true, aud: params.get('client_id'),
      nonce: params.get('nonce'), iat: now, exp: now + 180,
    })}`;
    h.state.fetch = url => {
      if (url === 'https://www.googleapis.com/oauth2/v3/certs') return { keys: [jwk] };
      assert.equal(url, 'https://oauth2.googleapis.com/token');
      return { id_token: `${input}.${sign('RSA-SHA256', Buffer.from(input), pair.privateKey).toString('base64url')}`,
        access_token: 'synthetic-do-not-persist' };
    };
    return { ...rt.auth.callback({ code: 'synthetic-code', state: params.get('state') }), proof };
  };
}

test('la rotación OAuth descarta sólo namespace efímero previo y no reactiva sesiones al restaurar la config anterior', () => {
  const h = syntheticRuntime();
  const verify = syntheticOidc(h);
  h.initialize();
  const invite = h.invite();
  h.enable();
  const rt = h.runtime();
  h.observe(rt);
  h.bind(invite.principalId);
  const login = rt.auth.redeem(verify(rt, 'admin@gmail.com', 'admin-sub', invite.admissionCode));
  assert.equal(rt.auth.session(login.session).id, invite.principalId);
  const old = h.props.get('SIAC_GMAIL_OAUTH_CLIENT_ID');
  const anchor = h.props.get('SIAC_GMAIL_REGISTRY_ANCHOR');
  h.props.set('SIAC_GMAIL_OAUTH_CLIENT_ID', 'rotated.apps.googleusercontent.com');
  assert.equal(rt.auth.session(login.session), null);
  const rotated = h.runtime();
  assert.equal(rotated.auth.session(login.session), null);
  assert.equal([...h.props.keys()].filter(k => k.startsWith('SIAC_GMAIL_AUTH_V1_')).length, 0);
  assert.equal(h.props.get('SIAC_GMAIL_REGISTRY_ANCHOR'), anchor);
  h.props.set('SIAC_GMAIL_OAUTH_CLIENT_ID', old);
  assert.equal(h.runtime().auth.session(login.session), null);
});

test('fin de semana: el editor reemite al admin vinculado exacto sin rol, sesión ni cambio de identidad', () => {
  const h = syntheticRuntime();
  const verify = syntheticOidc(h);
  h.initialize();
  const invite = h.invite();
  h.enable();
  const rt = h.runtime();
  h.observe(rt);
  h.bind(invite.principalId);
  const admin = h.observe(rt);
  const recovery = ({ principalId = admin.id, sub = 'admin-sub' } = {}) => h.context.siacGmailRecoverAdminAdmissionFromEditor_({
    requestId: 'weekend-recovery', principalId, sub,
  });
  h.state.now += 3 * 24 * 60 * 60 * 1000;
  assert.throws(() => verify(rt, 'admin@gmail.com', 'admin-sub', invite.admissionCode), denied);
  h.state.active = 'admin@gmail.com';
  assert.throws(recovery, denied);
  h.state.active = owner;
  h.state.effective = 'admin@gmail.com';
  assert.throws(recovery, denied);
  h.state.effective = owner;
  h.props.set('SIAC_GMAIL_SETUP_ENABLED', 'false');
  assert.throws(recovery, denied);
  h.props.set('SIAC_GMAIL_SETUP_ENABLED', 'true');
  assert.throws(() => recovery({ sub: 'different-sub' }), denied);
  assert.throws(() => recovery({ principalId: 'A'.repeat(43) }), denied);
  const issued = recovery();
  assert.ok(issued.admissionCode);
  assert.equal(issued.session, undefined);
  assert.equal(recovery().admissionCode, undefined);
  assert.throws(() => rt.auth.redeem(verify(rt, 'admin@gmail.com', 'different-sub', issued.admissionCode)), denied);
  const login = rt.auth.redeem(verify(rt, 'admin@gmail.com', 'admin-sub', issued.admissionCode));
  assert.deepEqual(plain(rt.auth.session(login.session)), plain(admin));
});

test('perder el acuse de recuperación: esperar confirmación, repetir sin secreto y sustituir sólo con referencia explícita', () => {
  const h = syntheticRuntime();
  const verify = syntheticOidc(h);
  h.initialize();
  const invite = h.invite();
  h.enable();
  const rt = h.runtime();
  h.observe(rt);
  h.bind(invite.principalId);
  h.state.now += 24 * 60 * 60 * 1000;
  const recover = input => h.context.siacGmailRecoverAdminAdmissionFromEditor_(input);
  const command = { requestId: 'lost-recovery', principalId: invite.principalId, sub: 'admin-sub' };
  h.state.failNext = 'late';
  assert.throws(() => recover(command), denied);
  const replacement = { ...command, requestId: 'new-recovery', replacesRequestId: 'lost-recovery' };
  assert.throws(() => recover(replacement), denied);
  h.finishLate();
  const replay = recover(command);
  assert.equal(replay.replayed, true);
  assert.equal(replay.admissionCode, undefined);
  h.props.set('SIAC_GMAIL_RECOVER_ADMIN_ADMISSION_JSON', JSON.stringify(replacement));
  const result = recover();
  assert.ok(result.admissionCode);
  assert.equal(recover().admissionCode, undefined);
  assert.throws(() => rt.auth.redeem(verify(rt, 'admin@gmail.com', 'different', result.admissionCode)), denied);
  const { session } = rt.auth.redeem(verify(rt, 'admin@gmail.com', 'admin-sub', result.admissionCode));
  assert.equal(rt.auth.session(session).id, invite.principalId);
});

test('el editor consulta sólo el acuse exacto de bind confirmado; no puede reabrir ni sustituir el bootstrap', () => {
  const h = syntheticRuntime();
  h.initialize();
  let chosen = h.invite();
  h.context.siacGmailBootstrapCancelFromEditor_({ requestId: 'cancel-editor', principalId: chosen.principalId });
  chosen = h.context.siacGmailBootstrapInviteFromEditor_({ requestId: 'replacement-editor', email: 'admin2@gmail.com' });
  h.enable();
  const rt = h.runtime();
  h.observe(rt, { issuer: 'https://accounts.google.com', sub: 'admin-sub', email: 'admin2@gmail.com' });
  const input = { requestId: 'bootstrap-2', principalId: chosen.principalId, sub: 'admin-sub' };
  const query = arg => h.context.siacGmailBootstrapBindReceiptFromEditor_(arg);
  assert.equal(query(input), null);
  h.state.failNext = 'late';
  assert.throws(() => h.bind(chosen.principalId), denied);
  assert.throws(() => query(input), denied);
  h.finishLate();
  assert.equal(query(input).ordinal, 5);
  assert.equal(query(input).replayed, true);
  assert.equal(query({ ...input, sub: 'wrong-sub' }), null);
  h.state.active = 'admin2@gmail.com';
  assert.throws(() => query(input), denied);
  h.state.active = owner;
  assert.throws(() => h.bind(chosen.principalId), denied);
  assert.throws(h.invite, denied);
});

test('Google simulado firma la observación; sólo un bind exacto y una época vigente permiten sesión', () => {
  const h = syntheticRuntime();
  const verify = syntheticOidc(h);
  h.initialize();
  const candidate = h.invite();
  h.enable();
  const rt = h.runtime();
  assert.throws(() => rt.auth.redeem(verify(rt, 'admin@gmail.com', 'admin-sub', candidate.admissionCode)), denied);
  const pending = h.context.siacGmailBootstrapCandidateFromEditor_();
  assert.equal(pending.observation.sub, 'admin-sub');
  h.bind(candidate.principalId);
  const admin = rt.auth.redeem(verify(rt, 'admin@gmail.com', 'admin-sub', candidate.admissionCode)).session;
  const mutate = (action, fields) => rt.transaction(store => rt.registry.mutate(store, rt.auth.session(admin, store),
    { action, requestId: `admin-${action}`, ...fields }));
  const author = mutate('preregister', { email: 'author@gmail.com' });
  const invite = mutate('issueAdmission', { principalId: author.principalId });
  assert.throws(() => rt.auth.redeem(verify(rt, 'author@gmail.com', 'author-sub', invite.admissionCode)), denied);
  mutate('bind', { principalId: author.principalId, sub: 'author-sub' });
  const authorSession = rt.auth.redeem(verify(rt, 'author@gmail.com', 'author-sub', invite.admissionCode)).session;
  assert.equal(rt.auth.session(authorSession).id, author.principalId);
  mutate('revoke', { principalId: author.principalId });
  assert.equal(rt.auth.session(authorSession), null);
  assert.ok(!JSON.stringify([...h.props.values()]).includes('synthetic-do-not-persist'));
});
