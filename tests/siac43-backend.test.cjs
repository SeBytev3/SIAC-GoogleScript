'use strict';

const assert = require('node:assert/strict');
const { createHash, createHmac, generateKeyPairSync, sign } = require('node:crypto');
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { assertGasCompatibility, scanGasCompatibility } = require('../profiles/gmail42/integration/gas-syntax-guard.cjs');

const ROOT = path.resolve(__dirname, '..');
const STAGE43_SCRIPT = path.join(ROOT, 'scripts', 'stage-siac43-gmail.cjs');
const STAGE43_MODULE = path.join(ROOT, 'profiles', 'gmail43', 'integration', 'stage43.cjs');
const DOMAIN43_FILE = path.join(ROOT, 'profiles', 'gmail43', 'src', 'Siac43Domain.gs');

const plain = value => JSON.parse(JSON.stringify(value));
const digest = input => createHash('sha256').update(input).digest('base64url');
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'siac43-test-kid', alg: 'RS256', use: 'sig' };
const jwks = { keys: [jwk] };
const jwtHeader = { alg: 'RS256', kid: jwk.kid, typ: 'JWT' };
const encodeB64Url = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
const makeIdToken = (claims, key = pair.privateKey) => {
  const input = `${encodeB64Url(jwtHeader)}.${encodeB64Url(claims)}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')}`;
};

function createStaged43Harness(options = {}) {
  assert.ok(existsSync(STAGE43_SCRIPT), `Falta ${STAGE43_SCRIPT}`);
  assert.ok(existsSync(STAGE43_MODULE), `Falta ${STAGE43_MODULE}`);
  assert.ok(existsSync(DOMAIN43_FILE), `Falta ${DOMAIN43_FILE}`);

  const { buildPackage } = require(STAGE43_SCRIPT);
  const pkg = buildPackage(options.buildOptions);

  const owner = options.ownerEmail ?? 'custodio.piloto@gmail.com';
  const clientId = 'siac43-synthetic.apps.googleusercontent.com';
  const clientSecret = 'synthetic-client-secret';
  const redirectUri = 'https://script.google.com/macros/s/siac43synthetic/exec';

  const props = new Map(Object.entries({
    SIAC_GMAIL_ENABLED: 'false',
    SIAC_GMAIL_SETUP_ENABLED: 'true',
    SIAC_GMAIL_OWNER_EMAIL: owner,
    SIAC_GMAIL_SPREADSHEET_ID: 'privateWorkbookSiac43Synthetic',
    SIAC_GMAIL_JOURNAL_ID: 'protectedJournalSiac43Synthetic',
    SIAC_GMAIL_EVIDENCE_FOLDER_ID: 'privateEvidenceSiac43Synthetic',
    SIAC_GMAIL_DOCS_FOLDER_ID: 'privateDocsSiac43Synthetic',
    SIAC_GMAIL_SECRET: '43'.repeat(32),
    SIAC_GMAIL_OAUTH_CLIENT_ID: clientId,
    SIAC_GMAIL_OAUTH_CLIENT_SECRET: clientSecret,
    SIAC_GMAIL_OAUTH_REDIRECT_URI: redirectUri,
    SIAC_GMAIL_POLICY_JSON: JSON.stringify({
      separateDuties: true,
      allowCoassignment: true,
      requiredSectionIds: [],
    }),
  }));

  const cacheMap = new Map();
  const state = {
    active: owner,
    effective: owner,
    locked: false,
    sheets: [],
    metadata: [],
    now: 1795500000000,
    ACL: new Map(),
    nextTokenClaims: null,
    serial: 0,
  };

  function applySheetBatch(requests) {
    const sheets = plain(state.sheets);
    const metadata = plain(state.metadata);
    for (const r of requests) {
      if (r.addSheet) {
        const p = r.addSheet.properties;
        if (sheets.some(s => s.properties.title === p.title || s.properties.sheetId === p.sheetId)) {
          throw new Error('duplicate sheet');
        }
        sheets.push({
          properties: { sheetType: 'GRID', gridProperties: { rowCount: 1000, columnCount: 26 }, ...p },
          data: [{ rowData: [] }],
        });
      } else if (r.createDeveloperMetadata) {
        const marker = r.createDeveloperMetadata.developerMetadata;
        if (metadata.some(m => m.metadataId === marker.metadataId)) throw new Error('duplicate fence');
        metadata.push(marker);
      } else if (r.updateCells) {
        const { start, rows } = r.updateCells;
        const grid = sheets.find(s => s.properties.sheetId === start.sheetId).data[0].rowData;
        for (let i = 0; i < rows.length; i++) {
          while (grid.length <= start.rowIndex + i) grid.push({ values: [] });
          while (grid[start.rowIndex + i].values.length < start.columnIndex + rows[i].values.length) {
            grid[start.rowIndex + i].values.push({});
          }
          grid[start.rowIndex + i].values.splice(start.columnIndex, rows[i].values.length, ...rows[i].values);
        }
      } else if (r.addProtectedRange) {
        const protection = r.addProtectedRange.protectedRange;
        sheets.find(s => s.properties.sheetId === protection.range.sheetId).protectedRanges = [protection];
      } else if (r.appendDimension) {
        const { sheetId, dimension, length } = r.appendDimension;
        assert.equal(dimension, 'ROWS');
        assert.ok(Number.isSafeInteger(length) && length > 0);
        const target = sheets.find(s => s.properties.sheetId === sheetId);
        assert.ok(target, 'appendDimension target sheet missing');
        target.properties.gridProperties.rowCount += length;
      } else {
        throw new Error(`unexpected batch request: ${JSON.stringify(Object.keys(r))}`);
      }
    }
    state.sheets = sheets;
    state.metadata = metadata;
  }

  const properties = {
    getProperty: key => props.get(key) ?? null,
    getProperties: () => Object.fromEntries(props),
    setProperty: (key, value) => {
      assert.ok(state.locked, 'setProperty requires lock');
      props.set(key, value);
    },
    deleteProperty: key => {
      assert.ok(state.locked, 'deleteProperty requires lock');
      props.delete(key);
    },
  };

  const scriptCache = {
    get(key) {
      const entry = cacheMap.get(key);
      if (!entry) return null;
      if (state.now >= entry.expiresAt) {
        cacheMap.delete(key);
        return null;
      }
      return entry.value;
    },
    put(key, value, ttlSeconds) {
      cacheMap.set(key, { value: String(value), expiresAt: state.now + Number(ttlSeconds) * 1000 });
    },
    remove(key) {
      cacheMap.delete(key);
    },
  };

  const ctx = vm.createContext({
    Date: class extends Date {
      static now() { return state.now; }
    },
    CacheService: {
      getScriptCache: () => scriptCache,
    },
    PropertiesService: {
      getScriptProperties: () => properties,
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => {
          assert.equal(state.locked, false, 'nested ScriptLock');
          state.locked = true;
          return true;
        },
        releaseLock: () => {
          assert.equal(state.locked, true, 'releaseLock without lock');
          state.locked = false;
        },
      }),
    },
    Session: {
      getActiveUser: () => ({ getEmail: () => state.active }),
      getEffectiveUser: () => ({ getEmail: () => state.effective }),
    },
    HtmlService: {
      createHtmlOutput: html => ({
        getContent: () => html,
        addMetaTag: () => ({ getContent: () => html }),
      }),
      createTemplateFromFile: name => ({
        evaluate: () => ({
          addMetaTag: () => ({ getContent: () => `<html>${name}</html>` }),
        }),
      }),
      createHtmlOutputFromFile: name => ({ getContent: () => `<!-- ${name} -->` }),
    },
    UrlFetchApp: {
      fetch(url) {
        assert.equal(state.locked, false, 'OAuth fetch must not hold ScriptLock');
        const body = url === 'https://oauth2.googleapis.com/token'
          ? JSON.stringify({ id_token: makeIdToken(state.nextTokenClaims), access_token: 'unused' })
          : JSON.stringify(jwks);
        return {
          getResponseCode: () => 200,
          getContent: () => Array.from(Buffer.from(body)),
          getContentText: () => body,
        };
      },
    },
    Drive: {
      Files: {
        get(id) {
          assert.equal(state.locked, false, 'Drive fetch must not hold ScriptLock');
          const type = id === props.get('SIAC_GMAIL_SPREADSHEET_ID') ? 'spreadsheet' : 'folder';
          return {
            id,
            mimeType: `application/vnd.google-apps.${type}`,
            ownedByMe: true,
            shared: false,
            trashed: false,
            owners: [{ emailAddress: owner, permissionId: 'owner-perm' }],
          };
        },
      },
      Permissions: {
        list(id) {
          assert.equal(state.locked, false, 'ACL check must not hold ScriptLock');
          return {
            permissions: [
              { id: 'owner-perm', emailAddress: owner, role: 'owner', type: 'user' },
              ...(state.ACL.get(id) || []),
            ],
          };
        },
      },
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA-256' },
      Charset: { UTF_8: 'UTF-8' },
      computeDigest: (_, value) => Array.from(createHash('sha256').update(value).digest(), b => b < 128 ? b : b - 256),
      computeHmacSha256Signature: (bytes, key) =>
        Array.from(createHmac('sha256', Buffer.from(key)).update(Buffer.from(bytes)).digest(), b => b < 128 ? b : b - 256),
      base64EncodeWebSafe: bytes => Buffer.from(Array.from(bytes, b => b & 255)).toString('base64url'),
      base64Encode: bytes => Buffer.from(Array.from(bytes, b => b & 255)).toString('base64'),
      base64Decode: text => Array.from(Buffer.from(text, 'base64'), b => b < 128 ? b : b - 256),
      newBlob: value => ({ getBytes: () => Array.from(Buffer.from(value), b => b < 128 ? b : b - 256) }),
      getUuid: () => uuid(++state.serial),
    },
    Sheets: {
      Spreadsheets: {
        get(id, { ranges } = {}) {
          assert.ok(state.locked);
          assert.equal(id, props.get('SIAC_GMAIL_SPREADSHEET_ID'));
          const all = {
            sheets: ranges
              ? ranges.map(range => state.sheets.find(s => s.properties.title === range.split('!')[0])).filter(Boolean)
              : state.sheets.map(s => ({ properties: s.properties })),
            developerMetadata: state.metadata,
          };
          return plain(all);
        },
        batchUpdate({ requests }, id) {
          assert.ok(state.locked);
          assert.equal(id, props.get('SIAC_GMAIL_SPREADSHEET_ID'));
          applySheetBatch(plain(requests));
          return { replies: requests.map(() => ({})) };
        },
      },
    },
    SpreadsheetApp: {
      openById: () => ({
        getSheetByName: title => {
          const sheet = state.sheets.find(s => s.properties.title === title);
          if (!sheet) return null;
          const rows = sheet.data[0].rowData;
          return {
            getSheetId: () => sheet.properties.sheetId,
            getLastRow: () => rows.length,
            getLastColumn: () => Math.max(0, ...rows.map(r => r.values.length)),
            getRange: (row, col, numRows, numCols) => ({
              getValues: () => Array.from({ length: numRows }, (_, rIdx) => {
                const rowData = rows[row - 1 + rIdx]?.values ?? [];
                return Array.from({ length: numCols }, (__, cIdx) => rowData[col - 1 + cIdx]?.userEnteredValue?.stringValue ?? '');
              }),
            }),
            appendRow: values => {
              rows.push({ values: values.map(v => ({ userEnteredValue: { stringValue: String(v) } })) });
            },
          };
        },
      }),
      flush: () => {},
    },
  });

  for (const { name, bytes } of pkg) {
    if (name.endsWith('.gs')) {
      vm.runInContext(bytes.toString('utf8'), ctx, { filename: name });
    }
  }

  function bootstrapAdmin(adminEmail = 'planeacion.admin@gmail.com', adminSub = 'sub-admin-1') {
    assert.equal(ctx.siacGmailInitializeFromEditor_().status, 'initialized');
    const invite = ctx.siacGmailBootstrapInviteFromEditor_({ requestId: 'boot-invite-1', email: adminEmail });
    props.set('SIAC_GMAIL_ENABLED', 'true');

    // Observe bootstrap candidate via legacy admission code
    const proof = digest('boot-proof');
    const challenge = digest(proof);
    const began = plain(ctx.authBegin({ challenge, admissionCode: invite.admissionCode }));
    assert.equal(began.ok, true);
    const authUrl = new URL(began.data.authorizationUrl);
    const nonce = authUrl.searchParams.get('nonce');
    const oauthState = authUrl.searchParams.get('state');
    state.nextTokenClaims = {
      iss: 'https://accounts.google.com',
      sub: adminSub,
      email: adminEmail,
      email_verified: true,
      aud: clientId,
      nonce,
      iat: Math.floor(state.now / 1000) - 5,
      exp: Math.floor(state.now / 1000) + 600,
    };
    const cb = ctx.siacGmailRuntime_().auth.callback({ code: 'auth-code-boot', state: oauthState });
    assert.ok(cb.handoff);

    ctx.siacGmailBootstrapBindFromEditor_({
      requestId: 'boot-bind-1',
      principalId: invite.principalId,
      sub: adminSub,
    });

    const session = loginDirect(adminEmail, adminSub);
    return { adminId: invite.principalId, token: session.session, email: adminEmail };
  }

  function loginDirect(email, sub, extra = {}) {
    const proof = digest(`proof:${email}:${++state.serial}`);
    const challenge = digest(proof);
    const began = plain(ctx.authBegin({ challenge }));
    assert.equal(began.ok, true, `authBegin failed: ${JSON.stringify(began)}`);
    const authUrl = new URL(began.data.authorizationUrl);
    assert.equal(authUrl.searchParams.get('prompt'), 'select_account');
    const oauthState = authUrl.searchParams.get('state');
    const nonce = authUrl.searchParams.get('nonce');
    state.nextTokenClaims = {
      iss: 'https://accounts.google.com',
      sub,
      email,
      email_verified: true,
      aud: clientId,
      nonce,
      iat: Math.floor(state.now / 1000) - 5,
      exp: Math.floor(state.now / 1000) + 600,
      ...extra.claims,
    };
    const out = ctx.doGet({
      parameter: { code: `code-${++state.serial}`, state: oauthState },
      parameters: { code: [`code-${state.serial}`], state: [oauthState] },
    });
    const html = out.getContent();
    const match = /<code id="siac-gmail-handoff">([A-Za-z0-9_-]{43})<\/code>/.exec(html);
    if (!match) {
      const err = new Error('OIDC callback did not emit handoff');
      err.html = html;
      throw err;
    }
    const handoff = match[1];
    const redeemed = plain(ctx.authRedeem({ attemptId: began.data.attemptId, proof, handoff }));
    assert.equal(redeemed.ok, true, `authRedeem failed: ${JSON.stringify(redeemed)}`);
    return { ...redeemed.data, html };
  }

  function rpc(action, payload, token) {
    return plain(ctx.rpc(action, payload, token));
  }

  function rpcOk(action, payload, token) {
    const res = rpc(action, payload, token);
    assert.equal(res.ok, true, `RPC ${action} falló: ${JSON.stringify(res)}`);
    return res.data;
  }

  return {
    pkg,
    ctx,
    props,
    cacheMap,
    state,
    owner,
    clientId,
    bootstrapAdmin,
    loginDirect,
    rpc,
    rpcOk,
    advanceClock(ms) { state.now += ms; },
  };
}

test('1) Login OIDC directo sin código de 43 chars: authBegin -> doGet postMessage/BroadcastChannel -> autoBind -> segundo ingreso bound', () => {
  const h = createStaged43Harness();
  const admin = h.bootstrapAdmin();

  // Admin sincroniza 22 programas
  const sync = h.rpcOk('syncPrograms', {}, admin.token);
  assert.equal(sync.added, 22);

  // Admin invita usuario directo con nombre, área válida y permisos
  const inv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-user-1',
    email: 'docente.sistemas@gmail.com',
    fullName: 'María Fernanda Gómez',
    areaId: 'D ING',
    grants: [{ role: 'reader', programId: 'prog-fe7aa937d845b3bd0dead710' }],
  }, admin.token);
  assert.equal(inv.admissionCode, undefined, 'No debe emitir código de 43 chars');
  assert.equal(inv.status, 'pending');
  assert.equal(inv.invitedByAdmin, true);

  // Primer ingreso directo -> autoBind atómico + HTML postMessage/BroadcastChannel + ?pli=1
  const pliPage = h.ctx.doGet({
    parameter: { pli: '1', authuser: '0' },
    parameters: { pli: ['1'], authuser: ['0'] },
    queryString: 'pli=1&authuser=0',
  });
  assert.match(pliPage.getContent(), /GmailIndex/);

  const first = h.loginDirect('docente.sistemas@gmail.com', 'sub-docente-1');
  assert.ok(first.session);
  assert.match(first.html, /postMessage/);
  assert.match(first.html, /BroadcastChannel/);
  assert.match(first.html, /window\.close/);
  assert.match(first.html, /id="siac-handoff-fallback"\s+hidden/);

  // Verificar que quedó bound y con grants promovidos
  const users = h.rpcOk('siac43UsersList', {}, admin.token);
  const docente = users.principals.find(p => p.email === 'docente.sistemas@gmail.com');
  assert.equal(docente.status, 'bound');
  assert.equal(docente.active, true);
  assert.equal(docente.areaId, 'D ING');
  assert.equal(docente.grants.length, 1);

  // Segundo ingreso de usuario ya bound con mismo sub
  const second = h.loginDirect('docente.sistemas@gmail.com', 'sub-docente-1');
  assert.ok(second.session);

  // Auditoría legible sin sub ni secretos
  const audit = h.rpcOk('siac43UserAudit', {}, admin.token);
  assert.ok(audit.items.length >= 2);
  const serializedAudit = JSON.stringify(audit);
  assert.doesNotMatch(serializedAudit, /sub-docente-1|sub-admin-1|journalActorKey/);
});

test('2) Rechazos de seguridad: no invitado, revocado/suspendido, custodio C, sub distinto, bootstrapInvite sin bind, evicción/manipulación CacheService y cuota', () => {
  const h = createStaged43Harness();
  const admin = h.bootstrapAdmin();

  // Invitado por admin, hace autoBind
  const u1 = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-sec-1',
    email: 'usuario.uno@gmail.com',
    fullName: 'Usuario Uno',
    areaId: 'PLA',
    grants: [],
  }, admin.token);
  const u1Session = h.loginDirect('usuario.uno@gmail.com', 'sub-u1');

  // a) Usuario no invitado
  assert.throws(() => h.loginDirect('intruso@gmail.com', 'sub-intruso'), /callback did not emit handoff/);

  // b) Custodio C
  assert.throws(() => h.loginDirect(h.owner, 'sub-owner'), /callback did not emit handoff/);

  // c) Suplantación de sub en usuario bound
  assert.throws(() => h.loginDirect('usuario.uno@gmail.com', 'sub-atacante'), /callback did not emit handoff/);

  // d) Usuario suspendido y restaurado y revocado
  h.rpcOk('siac43UserToggle', {
    requestId: 'susp-1',
    principalId: u1.principalId,
    action: 'suspend',
  }, admin.token);
  assert.equal(h.rpc('siac43MyWorkspace', {}, u1Session.session).ok, false, 'Sesión previa debe invalidarse al suspender');
  assert.throws(() => h.loginDirect('usuario.uno@gmail.com', 'sub-u1'), /callback did not emit handoff/);

  h.rpcOk('siac43UserToggle', {
    requestId: 'rest-1',
    principalId: u1.principalId,
    action: 'restore',
  }, admin.token);
  const restoredSession = h.loginDirect('usuario.uno@gmail.com', 'sub-u1');
  assert.ok(restoredSession.session);

  h.rpcOk('siac43UserToggle', {
    requestId: 'rev-1',
    principalId: u1.principalId,
    action: 'revoke',
  }, admin.token);
  assert.throws(() => h.loginDirect('usuario.uno@gmail.com', 'sub-u1'), /callback did not emit handoff/);

  // e) Impide suspender/revocar al último admin activo
  assert.equal(h.rpc('siac43UserToggle', {
    requestId: 'self-rev',
    principalId: admin.adminId,
    action: 'revoke',
  }, admin.token).ok, false);

  // f) Cuenta bootstrapInvite sin bootstrapBind (en entorno pre-bootstrapped) no hace autoBind
  const hBoot = createStaged43Harness();
  assert.equal(hBoot.ctx.siacGmailInitializeFromEditor_().status, 'initialized');
  hBoot.ctx.siacGmailBootstrapInviteFromEditor_({ requestId: 'b-inv', email: 'cand@gmail.com' });
  hBoot.props.set('SIAC_GMAIL_ENABLED', 'true');
  assert.throws(() => hBoot.loginDirect('cand@gmail.com', 'sub-cand'), /callback did not emit handoff/);

  // g) Evicción y manipulación HMAC en CacheService fallan cerrado
  const u2 = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-cache-1',
    email: 'cache.test@gmail.com',
    fullName: 'Cache Test',
    areaId: 'TIC',
    grants: [],
  }, admin.token);
  assert.ok(u2.principalId);
  const s2 = h.loginDirect('cache.test@gmail.com', 'sub-cache-1');
  assert.equal(h.rpc('siac43MyWorkspace', {}, s2.session).ok, true);

  // Tamper HMAC in cache
  for (const [k, v] of h.cacheMap.entries()) {
    if (k.includes(':session:')) {
      const parsed = JSON.parse(v.value);
      parsed.tag = 'A'.repeat(43);
      h.cacheMap.set(k, { ...v, value: JSON.stringify(parsed) });
    }
  }
  assert.equal(h.rpc('siac43MyWorkspace', {}, s2.session).ok, false);

  // Evict cache entirely -> fails closed
  h.cacheMap.clear();
  assert.equal(h.rpc('siac43MyWorkspace', {}, admin.token).ok, false);

  // h) Limitador deslizante direct-begin-quota (60 intentos en 5 min; 61º rechazado)
  const hQuota = createStaged43Harness();
  hQuota.bootstrapAdmin();
  hQuota.advanceClock(5 * 60 * 1000 + 1);
  for (let i = 0; i < 60; i++) {
    const res = plain(hQuota.ctx.authBegin({ challenge: digest(`q-${i}`) }));
    assert.equal(res.ok, true, `Intento ${i + 1} debía pasar`);
  }
  const over = plain(hQuota.ctx.authBegin({ challenge: digest('q-61') }));
  assert.equal(over.ok, false);
});

test('3) Escala >16 usuarios: 25 usuarios concurrentes sin error 500000 bytes en PropertiesService y lectura compatible 513/2051', () => {
  const h = createStaged43Harness();
  const admin = h.bootstrapAdmin();
  h.rpcOk('syncPrograms', {}, admin.token);

  const sessions = [];
  for (let i = 1; i <= 25; i++) {
    const email = `colaborador${i}@gmail.com`;
    const inv = h.rpcOk('siac43UserInvite', {
      requestId: `scale-inv-${i}`,
      email,
      fullName: `Colaborador Número ${i}`,
      areaId: 'D ING',
      grants: [{ role: 'reader', programId: 'prog-fe7aa937d845b3bd0dead710' }],
    }, admin.token);
    assert.ok(inv.principalId);
    const sess = h.loginDirect(email, `sub-scale-${i}`);
    sessions.push({ email, token: sess.session });
  }

  // Verificar que los 25 pueden consultar su espacio concurrentemente sin error PropertiesService 500k
  for (const s of sessions) {
    const ws = h.rpcOk('siac43MyWorkspace', {}, s.token);
    assert.equal(ws.profile.email, s.email);
  }
  const propKeys = [...h.props.keys()];
  assert.equal(propKeys.some(k => k.startsWith('SIAC_GMAIL_AUTH_V1_')), false,
    'PropertiesService no debe guardar artefactos efímeros');

  // Compatibilidad de lectura 513 vs 2051 en SIAC_GMAIL_REGISTRY
  const regSheet = h.state.sheets.find(s => s.properties.title === 'SIAC_GMAIL_REGISTRY');
  assert.equal(regSheet.properties.gridProperties.rowCount, 2051);
  regSheet.properties.gridProperties.rowCount = 513;
  const listLegacyGrid = h.rpcOk('siac43UsersList', {}, admin.token);
  assert.equal(listLegacyGrid.principals.length, 26);
});

test('4) Catálogo y deduplicación de programas por tildes/mayúsculas + 22 programas en siacProgramSeed_()', () => {
  const h = createStaged43Harness();
  const admin = h.bootstrapAdmin();

  const seed = plain(h.ctx.siacProgramSeed_());
  assert.equal(seed.length, 22);

  // Creación unilateral via createProgram queda bloqueada con FORBIDDEN
  const unilateral = h.rpc('createProgram', { name: 'Programa Unilateral' }, admin.token);
  assert.equal(unilateral.ok, false);
  assert.equal(unilateral.error.code, 'FORBIDDEN');

  // Rechaza creación duplicada incluso antes de syncPrograms vía siac43CheckProgramName
  for (const dupName of ['Ingenieria de sistemas', '  INGENIERÍA   DE SISTEMAS ', 'psicologia', 'Contaduria Publica']) {
    const dup = h.rpcOk('siac43CheckProgramName', { name: dupName }, admin.token);
    assert.ok(dup.exactMatch, `Debió detectar duplicado exacto: ${dupName}`);
    assert.equal(dup.canCreate, false);
  }

  // Sync de 22 programas oficiales
  const synced = h.rpcOk('syncPrograms', {}, admin.token);
  assert.equal(synced.added, 22);

  const ws = h.rpcOk('siac43MyWorkspace', {}, admin.token);
  assert.equal(ws.catalog.levels.length, 2);
  assert.equal(ws.catalog.faculties.length, 4);
  assert.equal(ws.catalog.programs.length, 22);
  assert.equal(ws.catalog.matrix.factors.length, 12);
  assert.equal(ws.catalog.matrix.characteristics.length, 41);
  assert.equal(ws.catalog.matrix.aspects.length, 61);
  assert.equal(ws.catalog.matrix.recommendations.length, 10);
  assert.equal(ws.catalog.alta2025Map.mappings.length, 12);
});

test('5) Flujo Matriz + alta-2025 (Ingeniería de Sistemas): assignMatrix, sectionDecision (separateDuties), myWorkspace aislado y syncMatrixToReport', () => {
  const h = createStaged43Harness();
  const admin = h.bootstrapAdmin();
  h.rpcOk('syncPrograms', {}, admin.token);

  const ingId = 'prog-fe7aa937d845b3bd0dead710';

  // Invitar coordinación, 2 autores de áreas distintas, revisor y aprobador
  const coordInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-coord', email: 'coord.ing@gmail.com', fullName: 'Coordinación Ingeniería',
    areaId: 'D ING', grants: [{ role: 'coordination', programId: ingId }],
  }, admin.token);
  const coordToken = h.loginDirect('coord.ing@gmail.com', 'sub-coord').session;

  const report = h.rpcOk('createReport', {
    programId: ingId,
    macrostructureId: 'alta-2025',
    title: 'Autoevaluación Ingeniería de Sistemas 2026',
    period: '2026-2',
    reportYear: 2026,
  }, coordToken);

  const revInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-rev', email: 'revisor.ing@gmail.com', fullName: 'Revisor Par',
    areaId: 'SAC', grants: [{ role: 'reviewer', programId: ingId, reportId: report.id }],
  }, admin.token);
  const appInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-app', email: 'aprobador.ing@gmail.com', fullName: 'Aprobador Institucional',
    areaId: 'PLA', grants: [{ role: 'approver', programId: ingId, reportId: report.id }],
  }, admin.token);
  // Autor 1 asignado a Factor 1 (p868 -> cubre sus hijos por herencia!)
  const auth1Inv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-a1', email: 'autor.f1@gmail.com', fullName: 'Autor Factor 1',
    areaId: 'DIR', grants: [{ role: 'author', programId: ingId, reportId: report.id, sectionId: 'p868' }],
  }, admin.token);
  // Autor 2 asignado a Factor 2 (p959)
  const auth2Inv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-a2', email: 'autor.f2@gmail.com', fullName: 'Autor Factor 2',
    areaId: 'BIE', grants: [{ role: 'author', programId: ingId, reportId: report.id, sectionId: 'p959' }],
  }, admin.token);
  // Autor 1 también tiene grant de reviewer? Probemos separación de funciones con un usuario dual (admin/autor)
  const dualInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-dual', email: 'dual.user@gmail.com', fullName: 'Usuario Dual',
    areaId: 'PLA', grants: [
      { role: 'admin' },
      { role: 'author', programId: ingId, reportId: report.id, sectionId: 'p1599' },
    ],
  }, admin.token);

  const revToken = h.loginDirect('revisor.ing@gmail.com', 'sub-rev').session;
  const appToken = h.loginDirect('aprobador.ing@gmail.com', 'sub-app').session;
  const auth1Token = h.loginDirect('autor.f1@gmail.com', 'sub-a1').session;
  const auth2Token = h.loginDirect('autor.f2@gmail.com', 'sub-a2').session;
  const dualToken = h.loginDirect('dual.user@gmail.com', 'sub-dual').session;
  assert.ok(appInv && appToken);

  // Activar workflow del informe
  const wf = h.rpcOk('workflowActivate', {
    reportId: report.id,
    reviewerId: revInv.principalId,
    operationId: uuid(501),
  }, coordToken);

  // siac43AssignMatrix: asigna múltiples secciones en 1 evento compacto
  const assignRes = h.rpcOk('siac43AssignMatrix', {
    reportId: report.id,
    editionId: wf.editionId,
    expectedRevision: wf.revision,
    operationId: uuid(502),
    assignments: [
      { sectionId: 'p868', assignees: [auth1Inv.principalId], dueDate: '2027-03-15', areaId: 'DIR', aspectIds: ['ASP-01', 'ASP-02'] },
      { sectionId: 'p959', assignees: [auth2Inv.principalId], dueDate: '2027-03-20', areaId: 'BIE', aspectIds: ['ASP-53'] },
      { sectionId: 'p1599', assignees: [dualInv.principalId], dueDate: '2027-03-25', areaId: 'PLA', aspectIds: ['ASP-48'] },
    ],
  }, coordToken);
  assert.equal(assignRes.revision, wf.revision + 1);

  // Verificar rechazo si falta dueDate con assignees
  const missingDate = h.rpc('siac43AssignMatrix', {
    reportId: report.id,
    editionId: wf.editionId,
    expectedRevision: assignRes.revision,
    operationId: uuid(503),
    assignments: [
      { sectionId: 'p868', assignees: [auth1Inv.principalId], dueDate: null, areaId: 'DIR', aspectIds: ['ASP-01'] },
    ],
  }, coordToken);
  assert.equal(missingDate.ok, false);

  // siac43MyWorkspace: aislamiento entre Autor 1 y Autor 2
  const ws1 = h.rpcOk('siac43MyWorkspace', {}, auth1Token);
  const ws2 = h.rpcOk('siac43MyWorkspace', {}, auth2Token);
  assert.ok(ws1.myTasks.some(t => t.sectionId === 'p868'));
  assert.ok(!ws1.myTasks.some(t => t.sectionId === 'p959'), 'Autor 1 no debe ver pendientes de Autor 2');
  assert.ok(ws2.myTasks.some(t => t.sectionId === 'p959'));
  assert.ok(!ws2.myTasks.some(t => t.sectionId === 'p868'), 'Autor 2 no debe ver pendientes de Autor 1');

  // Incorporar contenido desde matriz a p868 (Ingeniería de Sistemas alta-2025)
  const syncRes = h.rpcOk('siac43SyncMatrixToReport', {
    reportId: report.id,
    editionId: wf.editionId,
    expectedRevision: assignRes.revision,
    operationId: uuid(504),
    matrixFactorId: 'F1',
    targetSectionId: 'p868',
    mode: 'replace',
    aspectEntries: [
      {
        aspectId: 'ASP-01',
        content: 'Articulación verificada del PEP de Ingeniería de Sistemas con la misión institucional UCC.',
        references: ['Acuerdo 01 PEP 2025'],
      },
    ],
  }, auth1Token);
  assert.equal(syncRes.revision, assignRes.revision + 1);

  // Flujo granular en_elaboracion -> en_revision -> requiere_ajustes -> en_revision -> aprobado
  const dec1 = h.rpcOk('siac43SectionDecision', {
    reportId: report.id, editionId: wf.editionId, expectedRevision: syncRes.revision,
    operationId: uuid(505), sectionId: 'p868', status: 'en_revision', observation: '',
  }, auth1Token);
  assert.equal(dec1.status, 'en_revision');

  // Autor 1 NO puede aprobar ni devolver su propio envío
  assert.equal(h.rpc('siac43SectionDecision', {
    reportId: report.id, editionId: wf.editionId, expectedRevision: dec1.revision,
    operationId: uuid(506), sectionId: 'p868', status: 'aprobado', observation: '',
  }, auth1Token).ok, false);

  // Revisor ve p868 en su reviewQueue, Autor 1 NO
  const wsRev = h.rpcOk('siac43MyWorkspace', {}, revToken);
  assert.ok(wsRev.reviewQueue.some(q => q.sectionId === 'p868'));
  assert.equal(h.rpcOk('siac43MyWorkspace', {}, auth1Token).reviewQueue.some(q => q.sectionId === 'p868'), false);

  // Revisor intenta devolver sin observación -> rechazado
  assert.equal(h.rpc('siac43SectionDecision', {
    reportId: report.id, editionId: wf.editionId, expectedRevision: dec1.revision,
    operationId: uuid(507), sectionId: 'p868', status: 'requiere_ajustes', observation: '   ',
  }, revToken).ok, false);

  // Revisor devuelve con observación obligatoria
  const dec2 = h.rpcOk('siac43SectionDecision', {
    reportId: report.id, editionId: wf.editionId, expectedRevision: dec1.revision,
    operationId: uuid(508), sectionId: 'p868', status: 'requiere_ajustes',
    observation: 'Ampliar indicadores de impacto regional 2024-2025.',
  }, revToken);
  assert.equal(dec2.status, 'requiere_ajustes');

  // Autor 1 ve el ajuste en su workspace y reenvía a revisión
  const ws1Adj = h.rpcOk('siac43MyWorkspace', {}, auth1Token);
  const task1 = ws1Adj.myTasks.find(t => t.sectionId === 'p868');
  assert.equal(task1.status, 'requiere_ajustes');
  assert.match(task1.observation, /indicadores de impacto/);

  const dec3 = h.rpcOk('siac43SectionDecision', {
    reportId: report.id, editionId: wf.editionId, expectedRevision: dec2.revision,
    operationId: uuid(509), sectionId: 'p868', status: 'en_revision', observation: 'Ajustado con indicadores.',
  }, auth1Token);
  assert.equal(dec3.status, 'en_revision');

  // Revisor aprueba
  const dec4 = h.rpcOk('siac43SectionDecision', {
    reportId: report.id, editionId: wf.editionId, expectedRevision: dec3.revision,
    operationId: uuid(510), sectionId: 'p868', status: 'aprobado', observation: 'Cumple criterios.',
  }, revToken);
  assert.equal(dec4.status, 'aprobado');

  // Dual (admin + autor de p1599) envía p1599 a revisión y NO puede autoaprobarlo aunque sea admin!
  const dualSync = h.rpcOk('siac43SyncMatrixToReport', {
    reportId: report.id, editionId: wf.editionId, expectedRevision: dec4.revision,
    operationId: uuid(511), matrixFactorId: 'F10', targetSectionId: 'p1599', mode: 'replace',
    aspectEntries: [{ aspectId: 'ASP-48', content: 'Escalafón y desarrollo docente.', references: [] }],
  }, dualToken);
  const dualSend = h.rpcOk('siac43SectionDecision', {
    reportId: report.id, editionId: wf.editionId, expectedRevision: dualSync.revision,
    operationId: uuid(512), sectionId: 'p1599', status: 'en_revision', observation: '',
  }, dualToken);
  assert.equal(h.rpc('siac43SectionDecision', {
    reportId: report.id, editionId: wf.editionId, expectedRevision: dualSend.revision,
    operationId: uuid(513), sectionId: 'p1599', status: 'aprobado', observation: '',
  }, dualToken).ok, false, 'Admin no puede autoaprobar su propio envío');
  assert.equal(h.rpcOk('siac43MyWorkspace', {}, dualToken).reviewQueue.some(q => q.sectionId === 'p1599'), false);

  // Admin consolidado ve resumen por Facultad/Programa/Factor
  const wsAdmin = h.rpcOk('siac43MyWorkspace', {}, admin.token);
  assert.ok(wsAdmin.summary.programs.length >= 1);
  const ingSummary = wsAdmin.summary.programs.find(p => p.programId === ingId);
  assert.ok(ingSummary);
  assert.equal(ingSummary.counts.aprobado, 1);
});

test('6) El paquete staged SIAC 4.3 completo pasa assertGasCompatibility con 0 issues', () => {
  assert.ok(existsSync(STAGE43_SCRIPT), `Falta ${STAGE43_SCRIPT}`);
  const { buildPackage, stage } = require(STAGE43_SCRIPT);
  const files = buildPackage();
  const res = scanGasCompatibility(files);
  assert.equal(res.ok, true, res.issues.map(i => `${i.file}:${i.line}:${i.column} [${i.kind}] ${i.message}`).join('\n'));
  assert.doesNotThrow(() => assertGasCompatibility(files));
  assert.ok(files.some(f => f.name === 'Siac43CatalogData.gs'));
  assert.ok(files.some(f => f.name === 'Siac43Domain.gs'));

  // Todas las declaraciones de nivel superior en Siac43Domain.gs terminan en _
  const domainCode = readFileSync(DOMAIN43_FILE, 'utf8');
  assert.doesNotMatch(domainCode, /\?\?=|\|\|=|&&=/);
  const topLevelDecls = [...domainCode.matchAll(/^(?:function|const|let|var)\s+([A-Za-z_$][\w$]*)/gm)].map(m => m[1]);
  assert.ok(topLevelDecls.length > 0);
  for (const name of topLevelDecls) {
    assert.ok(name.endsWith('_'), `Identificador global sin sufijo _ en Siac43Domain.gs: ${name}`);
  }

  // Verifica escritura en directorio temporal fuera del proyecto
  const tmpParent = mkdtempSync(path.join(os.tmpdir(), 'siac43-stage-'));
  const outDir = path.join(tmpParent, 'pkg43');
  try {
    const count = stage(outDir);
    assert.equal(count, files.length);
  } finally {
    rmSync(tmpParent, { recursive: true, force: true });
  }
});

test('7) siac43UserUpdate (pending/bound), setGrants en pending, rechazos no-admin, límite 60000 chars y aislamiento de summary', () => {
  const h = createStaged43Harness();
  const admin = h.bootstrapAdmin();
  h.rpcOk('syncPrograms', {}, admin.token);
  const ingId = 'prog-fe7aa937d845b3bd0dead710';
  const psiId = 'prog-c2b78c90f214c5ec2b2cac23';

  // Invitar pendiente y actualizar perfil + intendedGrants via siac43UserUpdate y setGrants
  const pending = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-upd-1', email: 'pendiente.upd@gmail.com', fullName: 'Nombre Inicial',
    areaId: 'DIR', grants: [{ role: 'reader', programId: ingId }],
  }, admin.token);
  const updPending = h.rpcOk('siac43UserUpdate', {
    requestId: 'upd-1', principalId: pending.principalId, fullName: 'Nombre Actualizado',
    areaId: 'PLA', grants: [{ role: 'coordination', programId: ingId }],
  }, admin.token);
  assert.equal(updPending.user.fullName, 'Nombre Actualizado');
  assert.equal(updPending.user.areaId, 'PLA');
  assert.deepEqual(updPending.user.intendedGrants, [{ role: 'gestor_planeacion', programId: ingId, capabilities: ['coordinate'] }]);

  // setGrants también funciona en cuentas pending actualizando intendedGrants
  h.rpcOk('registryMutate', {
    action: 'setGrants', requestId: 'sg-pend-1', principalId: pending.principalId,
    grants: [{ role: 'coordination', programId: ingId }, { role: 'reader', programId: psiId }],
  }, admin.token);

  // Al ingresar con Google, autoBind promueve intendedGrants a grants efectivos
  const pendingSess = h.loginDirect('pendiente.upd@gmail.com', 'sub-pend-upd');
  const listAfter = h.rpcOk('siac43UsersList', {}, admin.token);
  const boundUser = listAfter.principals.find(p => p.id === pending.principalId);
  assert.equal(boundUser.status, 'bound');
  assert.equal(boundUser.grants.length, 2);

  // Actualizar usuario bound via siac43UserUpdate -> incrementa epoch e invalida sesión previa
  const updBound = h.rpcOk('siac43UserUpdate', {
    requestId: 'upd-2', principalId: pending.principalId, fullName: 'Nombre Final',
    areaId: 'SAC', grants: [{ role: 'coordination', programId: ingId }],
  }, admin.token);
  assert.equal(updBound.user.grants.length, 1);
  assert.equal(h.rpc('siac43MyWorkspace', {}, pendingSess.session).error.code, 'UNAUTHENTICATED');
  const coordSess = h.loginDirect('pendiente.upd@gmail.com', 'sub-pend-upd');

  // No-admin rechazado en todas las operaciones de administración de usuarios
  for (const [act, pld] of [
    ['siac43UsersList', {}],
    ['siac43UserInvite', { requestId: 'no-adm-1', email: 'x@gmail.com', fullName: 'X', areaId: '', grants: [] }],
    ['siac43UserUpdate', { requestId: 'no-adm-2', principalId: pending.principalId, fullName: 'Y', areaId: '', grants: [] }],
    ['siac43UserToggle', { requestId: 'no-adm-3', principalId: pending.principalId, action: 'suspend' }],
    ['siac43UserAudit', {}],
  ]) {
    assert.equal(h.rpc(act, pld, coordSess.session).ok, false, `No-admin debió fallar en ${act}`);
  }

  // Admin no puede quitarse el último rol admin con siac43UserUpdate
  assert.equal(h.rpc('siac43UserUpdate', {
    requestId: 'strip-last-admin', principalId: admin.adminId, fullName: 'Admin', areaId: 'PLA', grants: [],
  }, admin.token).ok, false);

  // Crear dos informes (Ing y Psi) para validar aislamiento de summary + límite 60000 chars + append
  const rIng = h.rpcOk('createReport', {
    programId: ingId, macrostructureId: 'alta-2025', title: 'Inf Ing', period: '2026-2', reportYear: 2026,
  }, coordSess.session);
  h.rpcOk('siac43UserInvite', {
    requestId: 'inv-psi-coord', email: 'coord.psi@gmail.com', fullName: 'Coord Psi',
    areaId: 'D PSI', grants: [{ role: 'coordination', programId: psiId }],
  }, admin.token);
  const psiSess = h.loginDirect('coord.psi@gmail.com', 'sub-coord-psi');
  const rPsi = h.rpcOk('createReport', {
    programId: psiId, macrostructureId: 'alta-2025', title: 'Inf Psi', period: '2026-2', reportYear: 2026,
  }, psiSess.session);
  assert.ok(rPsi.id);

  // coordSess solo tiene grant en ingId -> summary solo muestra ingId
  const wsCoord = h.rpcOk('siac43MyWorkspace', {}, coordSess.session);
  assert.equal(wsCoord.summary.programs.length, 1);
  assert.equal(wsCoord.summary.programs[0].programId, ingId);

  // Activar rIng y probar mode: 'append' + límite 60000 UTF-16 en siac43SyncMatrixToReport
  const revInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-rev-7', email: 'rev7@gmail.com', fullName: 'Rev 7', areaId: 'SAC',
    grants: [{ role: 'reviewer', programId: ingId, reportId: rIng.id }],
  }, admin.token);
  const appInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-app-7', email: 'app7@gmail.com', fullName: 'App 7', areaId: 'PLA',
    grants: [{ role: 'approver', programId: ingId, reportId: rIng.id }],
  }, admin.token);
  assert.ok(appInv.principalId);
  h.loginDirect('rev7@gmail.com', 'sub-rev-7');
  h.loginDirect('app7@gmail.com', 'sub-app-7');
  const wf = h.rpcOk('workflowActivate', {
    reportId: rIng.id, reviewerId: revInv.principalId, operationId: uuid(701),
  }, coordSess.session);

  const s1 = h.rpcOk('siac43SyncMatrixToReport', {
    reportId: rIng.id, editionId: wf.editionId, expectedRevision: wf.revision,
    operationId: uuid(702), matrixFactorId: 'F1', targetSectionId: 'p868', mode: 'replace',
    aspectEntries: [{ aspectId: 'ASP-01', content: 'Primera entrada.', references: [] }],
  }, coordSess.session);
  const s2 = h.rpcOk('siac43SyncMatrixToReport', {
    reportId: rIng.id, editionId: wf.editionId, expectedRevision: s1.revision,
    operationId: uuid(703), matrixFactorId: 'F1', targetSectionId: 'p868', mode: 'append',
    aspectEntries: [{ aspectId: 'ASP-02', content: 'Segunda entrada.', references: ['Acta 02'] }],
  }, coordSess.session);
  assert.equal(s2.revision, s1.revision + 1);

  // Exceder 60000 UTF-16 falla cerrado
  const tooLong = h.rpc('siac43SyncMatrixToReport', {
    reportId: rIng.id, editionId: wf.editionId, expectedRevision: s2.revision,
    operationId: uuid(704), matrixFactorId: 'F1', targetSectionId: 'p868', mode: 'append',
    aspectEntries: [
      { aspectId: 'ASP-03', content: 'A'.repeat(20000), references: [] },
      { aspectId: 'ASP-04', content: 'B'.repeat(20000), references: [] },
      { aspectId: 'ASP-05', content: 'C'.repeat(20000), references: [] },
    ],
  }, coordSess.session);
  assert.equal(tooLong.ok, false);
});

test('8) ALTO #1: Migración explícita de grilla appendDimension (513 -> 2051) y eventos ordinal 513+', () => {
  const h = createStaged43Harness();
  const admin = h.bootstrapAdmin();
  h.rpcOk('syncPrograms', {}, admin.token);
  const ingId = 'prog-fe7aa937d845b3bd0dead710';

  // Simular libro legado SIAC 4.2 con rowCount = 513
  const regSheet = h.state.sheets.find(s => s.properties.title === 'SIAC_GMAIL_REGISTRY');
  regSheet.properties.gridProperties.rowCount = 513;

  // Invitar un usuario y avanzar hasta ordinal 512
  const u1 = h.rpcOk('siac43UserInvite', {
    requestId: 'mig-u1',
    email: 'migracion.u1@gmail.com',
    fullName: 'Usuario Migración',
    areaId: 'PLA',
    grants: [],
  }, admin.token);
  // bootstrapInvite(1), observe(2), bootstrapBind(3), inviteUser(4) => avanzar 5..511 en transacciones agrupadas y 512 por RPC
  const rtMig = h.ctx.siacGmailRuntime_();
  for (let start = 5; start <= 511; start += 64) {
    const end = Math.min(511, start + 63);
    rtMig.transaction(store => {
      const view = rtMig.registry.state(store);
      const adm = view.principals.get(admin.adminId);
      for (let ord = start; ord <= end; ord++) {
        rtMig.registry.mutate(store, { id: adm.id, epoch: adm.epoch }, {
          action: 'updateUser43',
          requestId: `mig-upd-${ord}`,
          principalId: u1.principalId,
          fullName: 'Usuario Migración',
          areaId: ord % 2 === 0 ? 'PLA' : 'TIC',
          grants: [],
        });
      }
    });
  }
  const res512 = h.rpcOk('siac43UserUpdate', {
    requestId: 'mig-upd-512',
    principalId: u1.principalId,
    fullName: 'Usuario Migración',
    areaId: 'PLA',
    grants: [],
  }, admin.token);
  assert.equal(res512.ordinal, 512);

  // Con rowCount = 513, el evento ordinal 513 debe fallar antes de migrar la grilla
  assert.equal(h.rpc('siac43UserUpdate', {
    requestId: 'mig-upd-513-before',
    principalId: u1.principalId,
    fullName: 'Usuario Migración',
    areaId: 'SAC',
    grants: [],
  }, admin.token).ok, false);

  // Protección: no permite migrar si está habilitado o si lo invoca un no-custodio
  assert.throws(() => h.ctx.siac43UpgradeRegistryGridFromEditor_());
  h.props.set('SIAC_GMAIL_ENABLED', 'false');
  h.state.active = 'intruso@gmail.com';
  assert.throws(() => h.ctx.siac43UpgradeRegistryGridFromEditor_());
  h.state.active = h.owner;

  // Migración válida en pausa por el custodio: 513 -> 2051
  const upgraded = plain(h.ctx.siac43UpgradeRegistryGridFromEditor_());
  assert.deepEqual(upgraded, { status: 'upgraded', from: 513, to: 2051 });
  const getRegRowCount = () => h.state.sheets.find(s => s.properties.title === 'SIAC_GMAIL_REGISTRY').properties.gridProperties.rowCount;
  assert.equal(getRegRowCount(), 2051);

  // Segunda ejecución es idempotente
  const already = plain(h.ctx.siac43UpgradeRegistryGridFromEditor_());
  assert.deepEqual(already, { status: 'already_upgraded', rows: 2051 });

  // Cualquier otro rowCount distinto de 513 y 2051 falla cerrado
  h.state.sheets.find(s => s.properties.title === 'SIAC_GMAIL_REGISTRY').properties.gridProperties.rowCount = 1000;
  assert.throws(() => h.ctx.siac43UpgradeRegistryGridFromEditor_());
  h.state.sheets.find(s => s.properties.title === 'SIAC_GMAIL_REGISTRY').properties.gridProperties.rowCount = 2051;

  // Reactivar y escribir eventos 513, 514 y 515 sin error
  h.props.set('SIAC_GMAIL_ENABLED', 'true');
  for (let ord = 513; ord <= 515; ord++) {
    const res = h.rpcOk('siac43UserUpdate', {
      requestId: `mig-upd-after-${ord}`,
      principalId: u1.principalId,
      fullName: 'Usuario Migración',
      areaId: 'DIR',
      grants: [],
    }, admin.token);
    assert.equal(res.ordinal, ord);
  }
});

test('9) MEDIO #2/#3/#4 + BAJO #5/#7: aislamiento summary/history, bloqueo saveContent/saveMaterials, assignableUsers coord, separateDuties por evidencia/tablas y auditoría excelRosterBatch', () => {
  const h = createStaged43Harness();
  const admin = h.bootstrapAdmin();
  h.rpcOk('syncPrograms', {}, admin.token);
  const ingId = 'prog-fe7aa937d845b3bd0dead710';

  const coordInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv9-coord', email: 'coord9@gmail.com', fullName: 'Coord No Admin',
    areaId: 'D ING', grants: [{ role: 'coordination', programId: ingId }],
  }, admin.token);
  const coordToken = h.loginDirect('coord9@gmail.com', 'sub-c9').session;

  const rep = h.rpcOk('createReport', {
    programId: ingId, macrostructureId: 'alta-2025', title: 'Informe Aislamiento 2026',
    period: '2026-2', reportYear: 2026,
  }, coordToken);

  const revInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv9-rev', email: 'rev9@gmail.com', fullName: 'Revisor Nueve',
    areaId: 'SAC', grants: [{ role: 'reviewer', programId: ingId, reportId: rep.id }],
  }, admin.token);
  const appInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv9-app', email: 'app9@gmail.com', fullName: 'Aprobador Nueve',
    areaId: 'PLA', grants: [{ role: 'approver', programId: ingId, reportId: rep.id }],
  }, admin.token);
  const a1Inv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv9-a1', email: 'a1.9@gmail.com', fullName: 'Autor Uno',
    areaId: 'DIR', grants: [{ role: 'author', programId: ingId, reportId: rep.id, sectionId: 'p868' }],
  }, admin.token);
  const a2Inv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv9-a2', email: 'a2.9@gmail.com', fullName: 'Autor Dos',
    areaId: 'BIE', grants: [
      { role: 'author', programId: ingId, reportId: rep.id, sectionId: 'p959' },
      { role: 'author', programId: ingId, reportId: rep.id, sectionId: 'p1599' },
    ],
  }, admin.token);
  const fullReaderInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv9-rfull', email: 'reader.full@gmail.com', fullName: 'Lector Completo',
    areaId: 'PLA', grants: [{ role: 'reader', programId: ingId, reportId: rep.id }],
  }, admin.token);
  const secReaderInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv9-rsec', email: 'reader.sec@gmail.com', fullName: 'Lector Parcial',
    areaId: 'TIC', grants: [{ role: 'reader', programId: ingId, reportId: rep.id, sectionId: 'p868' }],
  }, admin.token);
  const revUserInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv9-revoked', email: 'revocado9@gmail.com', fullName: 'Usuario Revocado',
    areaId: 'TIC', grants: [],
  }, admin.token);
  h.rpcOk('siac43UserToggle', { requestId: 'rev9-toggle', principalId: revUserInv.principalId, action: 'revoke' }, admin.token);
  assert.ok(coordInv && appInv && fullReaderInv && secReaderInv);

  const revToken = h.loginDirect('rev9@gmail.com', 'sub-r9').session;
  const appToken = h.loginDirect('app9@gmail.com', 'sub-app9').session;
  const a1Token = h.loginDirect('a1.9@gmail.com', 'sub-a19').session;
  const a2Token = h.loginDirect('a2.9@gmail.com', 'sub-a29').session;
  const fullReaderToken = h.loginDirect('reader.full@gmail.com', 'sub-rf9').session;
  const secReaderToken = h.loginDirect('reader.sec@gmail.com', 'sub-rs9').session;

  // MEDIO #4: coordination no-admin recibe assignableUsers sin sub ni journalActorKey y sin revocados
  const wsCoordInit = h.rpcOk('siac43MyWorkspace', {}, coordToken);
  assert.ok(Array.isArray(wsCoordInit.assignableUsers), 'coordination no-admin debe recibir assignableUsers');
  assert.ok(wsCoordInit.assignableUsers.some(u => u.id === a1Inv.principalId && u.fullName === 'Autor Uno'));
  assert.equal(wsCoordInit.assignableUsers.some(u => u.id === revUserInv.principalId), false, 'No debe incluir usuarios revocados');
  for (const u of wsCoordInit.assignableUsers) {
    assert.deepEqual(Object.keys(u).sort(), ['areaId', 'fullName', 'id', 'status']);
  }
  assert.equal('assignableUsers' in h.rpcOk('siac43MyWorkspace', {}, a1Token), false, 'Autor no debe recibir assignableUsers');

  const wf = h.rpcOk('workflowActivate', {
    reportId: rep.id, reviewerId: revInv.principalId, operationId: uuid(901),
  }, coordToken);
  const assignRes = h.rpcOk('siac43AssignMatrix', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: wf.revision, operationId: uuid(902),
    assignments: [
      { sectionId: 'p868', assignees: [a1Inv.principalId], dueDate: '2027-04-01', areaId: 'DIR', aspectIds: ['ASP-01'] },
      { sectionId: 'p959', assignees: [a2Inv.principalId], dueDate: '2027-04-02', areaId: 'BIE', aspectIds: ['ASP-53'] },
    ],
  }, coordToken);

  // Autor 2 diligencia p959 y la envía a revisión; Revisor la devuelve con observación confidencial
  const repA2 = h.rpcOk('getReport', { reportId: rep.id }, a2Token);
  const sec959 = repA2.sections.find(s => s.id === 'p959');
  const sc2 = h.rpcOk('saveContent', {
    programId: ingId, reportId: rep.id, editionId: wf.editionId, expectedRevision: assignRes.revision,
    operationId: uuid(903), sectionId: 'p959', revision: sec959.revision, content: 'Contenido privado Factor 2.',
  }, a2Token);
  const send2 = h.rpcOk('siac43SectionDecision', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: sc2.revision,
    operationId: uuid(904), sectionId: 'p959', status: 'en_revision', observation: '',
  }, a2Token);
  const ret2 = h.rpcOk('siac43SectionDecision', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: send2.revision,
    operationId: uuid(905), sectionId: 'p959', status: 'requiere_ajustes', observation: 'Observación secreta de Factor 2',
  }, revToken);

  // MEDIO #2: Autor 1 (parcial en p868) NO debe ver factors, sectionDetails ni history/observaciones de p959
  const wsA1 = h.rpcOk('siac43MyWorkspace', {}, a1Token);
  const serializedA1 = JSON.stringify(wsA1);
  assert.doesNotMatch(serializedA1, /Observación secreta de Factor 2|Autor Dos/);
  if (wsA1.summary.programs.length) {
    assert.deepEqual(wsA1.summary.programs[0].factors, []);
    assert.deepEqual(wsA1.summary.programs[0].sectionDetails, []);
    assert.ok(wsA1.summary.programs[0].history.every(item => !item.observation || !item.observation.includes('Factor 2')));
  }

  // MEDIO #2: Lector (completo o por sección) en Borrador NO debe recibir summaryPrograms del borrador
  assert.equal(h.rpcOk('siac43MyWorkspace', {}, fullReaderToken).summary.programs.length, 0);
  assert.equal(h.rpcOk('siac43MyWorkspace', {}, secReaderToken).summary.programs.length, 0);

  // MEDIO #3: Bloqueo de saveContent y saveMaterials cuando sección está en_revision o aprobado
  const repA1 = h.rpcOk('getReport', { reportId: rep.id }, a1Token);
  const sec868 = repA1.sections.find(s => s.id === 'p868');
  const sc1 = h.rpcOk('saveContent', {
    programId: ingId, reportId: rep.id, editionId: wf.editionId, expectedRevision: ret2.revision,
    operationId: uuid(906), sectionId: 'p868', revision: sec868.revision, content: 'Contenido inicial Factor 1.',
  }, a1Token);
  const send1 = h.rpcOk('siac43SectionDecision', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: sc1.revision,
    operationId: uuid(907), sectionId: 'p868', status: 'en_revision', observation: '',
  }, a1Token);

  const blockedContentRev = h.rpc('saveContent', {
    programId: ingId, reportId: rep.id, editionId: wf.editionId, expectedRevision: send1.revision,
    operationId: uuid(908), sectionId: 'p868', revision: sc1.sectionRevision, content: 'Intento en revisión.',
  }, a1Token);
  assert.equal(blockedContentRev.ok, false);
  assert.equal(blockedContentRev.error.code, 'CONFLICT');

  const blockedMatRev = h.rpc('saveMaterials', {
    programId: ingId, reportId: rep.id, editionId: wf.editionId, expectedRevision: send1.revision,
    operationId: uuid(909), sectionId: 'p868', revision: sc1.sectionRevision, tables: [], references: [{ title: 'Ref bloqueada' }],
  }, a1Token);
  assert.equal(blockedMatRev.ok, false);
  assert.equal(blockedMatRev.error.code, 'CONFLICT');

  // Revisor devuelve p868 -> requiere_ajustes -> Autor 1 puede editar otra vez -> reenvía -> Revisor aprueba
  const ret1 = h.rpcOk('siac43SectionDecision', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: send1.revision,
    operationId: uuid(910), sectionId: 'p868', status: 'requiere_ajustes', observation: 'Ajustar redacción.',
  }, revToken);
  const sc1b = h.rpcOk('saveContent', {
    programId: ingId, reportId: rep.id, editionId: wf.editionId, expectedRevision: ret1.revision,
    operationId: uuid(911), sectionId: 'p868', revision: sc1.sectionRevision, content: 'Contenido ajustado Factor 1.',
  }, a1Token);
  const send1b = h.rpcOk('siac43SectionDecision', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: sc1b.revision,
    operationId: uuid(912), sectionId: 'p868', status: 'en_revision', observation: '',
  }, a1Token);
  const appr1 = h.rpcOk('siac43SectionDecision', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: send1b.revision,
    operationId: uuid(913), sectionId: 'p868', status: 'aprobado', observation: 'Aprobado.',
  }, revToken);

  const blockedContentAppr = h.rpc('saveContent', {
    programId: ingId, reportId: rep.id, editionId: wf.editionId, expectedRevision: appr1.revision,
    operationId: uuid(914), sectionId: 'p868', revision: sc1b.sectionRevision, content: 'Intento aprobado.',
  }, a1Token);
  assert.equal(blockedContentAppr.ok, false);
  assert.equal(blockedContentAppr.error.code, 'CONFLICT');

  const blockedMatAppr = h.rpc('saveMaterials', {
    programId: ingId, reportId: rep.id, editionId: wf.editionId, expectedRevision: appr1.revision,
    operationId: uuid(915), sectionId: 'p868', revision: sc1b.sectionRevision, tables: [], references: [{ title: 'Ref aprobada' }],
  }, a1Token);
  assert.equal(blockedMatAppr.ok, false);
  assert.equal(blockedMatAppr.error.code, 'CONFLICT');

  // BAJO #5: separateDuties impide aprobar una sección donde el revisor (o coord) aportó evidencia/tablas/referencias
  const coordAuthorInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv9-ca', email: 'coord.ev@gmail.com', fullName: 'Coord Con Evidencia',
    areaId: 'D ING', grants: [{ role: 'coordination', programId: ingId }],
  }, admin.token);
  const coordEvToken = h.loginDirect('coord.ev@gmail.com', 'sub-cev9').session;
  assert.ok(coordAuthorInv);

  // CoordEv vincula una evidencia en p959 antes de que a2 la envíe a revisión
  const evLinkRes = h.rpcOk('evidenceLink', {
    programId: ingId, reportId: rep.id, editionId: wf.editionId, expectedRevision: appr1.revision,
    operationId: uuid(916), title: 'Soporte Coord', url: 'https://ucc.edu.co/soporte', sectionIds: ['p959'],
  }, coordEvToken);
  const send2b = h.rpcOk('siac43SectionDecision', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: evLinkRes.revision,
    operationId: uuid(917), sectionId: 'p959', status: 'en_revision', observation: '',
  }, a2Token);
  const selfApproveEv = h.rpc('siac43SectionDecision', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: send2b.revision,
    operationId: uuid(918), sectionId: 'p959', status: 'aprobado', observation: '',
  }, coordEvToken);
  assert.equal(selfApproveEv.ok, false, 'Quien aportó evidencia en p959 no puede aprobar p959');
  assert.equal(selfApproveEv.error.code, 'FORBIDDEN');

  // Aprobar p959 con Revisor legítimo y completar flujo del informe hasta Aprobado para validar reader parcial vs completo
  const appr2 = h.rpcOk('siac43SectionDecision', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: send2b.revision,
    operationId: uuid(919), sectionId: 'p959', status: 'aprobado', observation: 'OK',
  }, revToken);
  // También probar separateDuties cuando aportó referencias/tablas (provenance.references) en otra sección
  const assign1599 = h.rpcOk('siac43AssignMatrix', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: appr2.revision, operationId: uuid(921),
    assignments: [{ sectionId: 'p1599', assignees: [a2Inv.principalId], dueDate: '2027-04-05', areaId: 'PLA', aspectIds: ['ASP-48'] }],
  }, coordToken);
  const repInfo = h.rpcOk('getReport', { reportId: rep.id }, a2Token);
  const sec1599 = repInfo.sections.find(s => s.id === 'p1599');
  const sc1599 = h.rpcOk('saveContent', {
    programId: ingId, reportId: rep.id, editionId: wf.editionId, expectedRevision: assign1599.revision,
    operationId: uuid(922), sectionId: 'p1599', revision: sec1599.revision, content: 'Contenido 1599.',
  }, a2Token);
  // Usuario con approver + author en p1599 que guarda saveMaterials (referencia) y luego intenta aprobar
  const matUserInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv9-mat', email: 'mat.rev@gmail.com', fullName: 'Aprobador Con Referencia',
    areaId: 'SAC', grants: [
      { role: 'approver', programId: ingId, reportId: rep.id },
      { role: 'author', programId: ingId, reportId: rep.id, sectionId: 'p1599' },
    ],
  }, admin.token);
  const matUserToken = h.loginDirect('mat.rev@gmail.com', 'sub-mat9').session;
  const assign1599b = h.rpcOk('siac43AssignMatrix', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: sc1599.revision, operationId: uuid(923),
    assignments: [{ sectionId: 'p1599', assignees: [matUserInv.principalId, a2Inv.principalId], dueDate: '2027-04-05', areaId: 'PLA', aspectIds: ['ASP-48'] }],
  }, coordToken);
  const matSave = h.rpcOk('saveMaterials', {
    programId: ingId, reportId: rep.id, editionId: wf.editionId, expectedRevision: assign1599b.revision,
    operationId: uuid(924), sectionId: 'p1599', revision: sc1599.sectionRevision + 1,
    tables: [], references: [{ title: 'Referencia aportada por revisor' }],
  }, matUserToken);
  // Quitamos a matUser de assignees para aislar que provenance.references por sí sola bloquea
  const assign1599c = h.rpcOk('siac43AssignMatrix', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: matSave.revision, operationId: uuid(925),
    assignments: [{ sectionId: 'p1599', assignees: [a2Inv.principalId], dueDate: '2027-04-05', areaId: 'PLA', aspectIds: ['ASP-48'] }],
  }, coordToken);
  const send1599 = h.rpcOk('siac43SectionDecision', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: assign1599c.revision,
    operationId: uuid(926), sectionId: 'p1599', status: 'en_revision', observation: '',
  }, a2Token);
  const selfApproveMat = h.rpc('siac43SectionDecision', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: send1599.revision,
    operationId: uuid(927), sectionId: 'p1599', status: 'aprobado', observation: '',
  }, matUserToken);
  assert.equal(selfApproveMat.ok, false, 'Quien aportó referencias/materiales no puede aprobar la sección');
  assert.equal(selfApproveMat.error.code, 'FORBIDDEN');

  // Revisor aprueba p1599 y avanzamos el informe completo a Aprobado
  const appr1599 = h.rpcOk('siac43SectionDecision', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: send1599.revision,
    operationId: uuid(928), sectionId: 'p1599', status: 'aprobado', observation: 'OK',
  }, revToken);
  const subRep = h.rpcOk('workflowTransition', {
    programId: ingId, reportId: rep.id, editionId: wf.editionId, expectedRevision: appr1599.revision,
    operationId: uuid(929), transition: 'submit',
  }, coordToken);
  const valRep = h.rpcOk('workflowTransition', {
    programId: ingId, reportId: rep.id, editionId: wf.editionId, expectedRevision: subRep.revision,
    operationId: uuid(930), transition: 'validate',
  }, revToken);
  const approvedReport = h.rpcOk('workflowTransition', {
    programId: ingId, reportId: rep.id, editionId: wf.editionId, expectedRevision: valRep.revision,
    operationId: uuid(931), transition: 'approve',
  }, appToken);

  // MEDIO #2 en edición Aprobado: reader parcial ve solo p868, reader completo ve factors
  const wsSecApproved = h.rpcOk('siac43MyWorkspace', {}, secReaderToken);
  assert.equal(wsSecApproved.summary.programs.length, 1);
  assert.deepEqual(wsSecApproved.summary.programs[0].factors, []);
  assert.deepEqual(wsSecApproved.summary.programs[0].sectionDetails.map(d => d.sectionId), ['p868']);
  assert.deepEqual(wsSecApproved.summary.programs[0].history, []);

  const wsFullApproved = h.rpcOk('siac43MyWorkspace', {}, fullReaderToken);
  assert.equal(wsFullApproved.summary.programs.length, 1);
  assert.ok(wsFullApproved.summary.programs[0].factors.length >= 1);

  // A previous approved snapshot does not authorize the live correction.
  h.rpcOk('workflowTransition', {
    programId: ingId, reportId: rep.id, editionId: wf.editionId, expectedRevision: approvedReport.revision,
    operationId: uuid(932), transition: 'correct', observation: 'Abrir corrección controlada.',
  }, coordToken);
  for (const token of [revToken, appToken]) {
    const ws = h.rpcOk('siac43MyWorkspace', { includeBundle: true }, token);
    assert.ok(ws.bundle.list.reports.some(r => r.id === rep.id), 'Se conserva el acceso al informe congelado');
    assert.ok(!ws.summary.programs.some(p => p.reportId === rep.id), 'Una edición congelada no concede resumen del borrador vivo');
  }

  // BAJO #7: Desglose de excelRosterBatch en siac43UserAuditRpc_
  const adminEpoch = h.rpcOk('siac43UsersList', {}, admin.token).principals.find(p => p.id === admin.adminId);
  assert.ok(adminEpoch);
  const rt = h.ctx.siacGmailRuntime_();
  rt.transaction(store => {
    const view = rt.registry.state(store);
    const adm = view.principals.get(admin.adminId);
    rt.registry.mutate(store, { id: adm.id, epoch: adm.epoch }, {
      requestId: 'xl_batch_audit_000000000000000000000001',
      action: 'excelRosterBatch',
      changes: [
        { id: null, email: 'excel.nuevo@gmail.com', name: 'Excel Nuevo', grants: [{ role: 'reader', programId: ingId }] },
        { id: a1Inv.principalId, email: 'a1.9@gmail.com', name: 'Autor Uno Excel' },
      ],
      receipt: { previewId: 'xl_preview_000000000000000000000001', created: 1, updated: 1, unchanged: 0 },
    });
  });
  const auditAll = h.rpcOk('siac43UserAudit', {}, admin.token);
  const xlNewItem = auditAll.items.find(it => it.action === 'excelRosterBatch' && it.email === 'excel.nuevo@gmail.com');
  const xlUpdItem = auditAll.items.find(it => it.action === 'excelRosterBatch' && it.email === 'a1.9@gmail.com');
  assert.ok(xlNewItem, 'excelRosterBatch debe desglosar usuario creado');
  assert.equal(xlNewItem.fullName, 'Excel Nuevo');
  assert.equal(xlNewItem.status, 'pending');
  assert.ok(xlUpdItem, 'excelRosterBatch debe desglosar usuario actualizado');
  assert.equal(xlUpdItem.fullName, 'Autor Uno Excel');
  assert.equal(xlUpdItem.status, 'bound');

  const auditFiltered = h.rpcOk('siac43UserAudit', { principalId: xlNewItem.principalId }, admin.token);
  assert.equal(auditFiltered.items.length, 1);
  assert.equal(auditFiltered.items[0].email, 'excel.nuevo@gmail.com');
});
