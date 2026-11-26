'use strict';

const assert = require('node:assert/strict');
const { createHash, createHmac, generateKeyPairSync, sign } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { assertGasCompatibility, scanGasCompatibility } = require('../profiles/gmail42/integration/gas-syntax-guard.cjs');

const ROOT = path.resolve(__dirname, '..');
const STAGE43_SCRIPT = path.join(ROOT, 'scripts', 'stage-siac43-gmail.cjs');
const STAGE43_MODULE = path.join(ROOT, 'profiles', 'gmail43', 'integration', 'stage43.cjs');
const DOMAIN43_FILE = path.join(ROOT, 'profiles', 'gmail43', 'src', 'Siac43Domain.gs');
const MODEL43_FILE = path.join(ROOT, 'profiles', 'gmail43', 'src', 'Siac43Model.gs');

const plain = value => JSON.parse(JSON.stringify(value));
const digest = input => createHash('sha256').update(input).digest('base64url');
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'siac43-model-kid', alg: 'RS256', use: 'sig' };
const jwks = { keys: [jwk] };
const jwtHeader = { alg: 'RS256', kid: jwk.kid, typ: 'JWT' };
const encodeB64Url = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
const makeIdToken = (claims, key = pair.privateKey) => {
  const input = `${encodeB64Url(jwtHeader)}.${encodeB64Url(claims)}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')}`;
};

function createModel43Harness(options = {}) {
  assert.ok(existsSync(STAGE43_SCRIPT), `Falta ${STAGE43_SCRIPT}`);
  assert.ok(existsSync(STAGE43_MODULE), `Falta ${STAGE43_MODULE}`);
  assert.ok(existsSync(DOMAIN43_FILE), `Falta ${DOMAIN43_FILE}`);
  assert.ok(existsSync(MODEL43_FILE), `Falta ${MODEL43_FILE}`);

  const { buildPackage } = require(STAGE43_SCRIPT);
  const pkg = options.pkg ?? buildPackage(options.buildOptions);

  const owner = options.ownerEmail ?? 'custodio.piloto@gmail.com';
  const clientId = 'siac43-synthetic.apps.googleusercontent.com';
  const clientSecret = 'synthetic-client-secret';
  const redirectUri = 'https://script.google.com/macros/s/siac43synthetic/exec';

  const props = options.shared?.props ?? new Map(Object.entries({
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

  const cacheMap = options.shared?.cacheMap ?? new Map();
  const state = options.shared?.state ?? {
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

  function reloadVm() {
    return createModel43Harness({
      pkg,
      ownerEmail: owner,
      shared: { props, cacheMap, state },
    });
  }

  return {
    pkg,
    ctx,
    props,
    cacheMap,
    state,
    owner,
    bootstrapAdmin,
    loginDirect,
    rpc,
    rpcOk,
    reloadVm,
    advanceClock(ms) { state.now += ms; },
  };
}

test('0) Compatibilidad ES2020 estricta y sufijos globales _ en Siac43Model.gs y Siac43Domain.gs', () => {
  const { buildPackage } = require(STAGE43_SCRIPT);
  const pkg = buildPackage();
  const scan = scanGasCompatibility(pkg);
  assert.equal(scan.issues.length, 0, `Issues GAS ES2020: ${JSON.stringify(scan.issues)}`);
  assertGasCompatibility(pkg);

  for (const filePath of [MODEL43_FILE, DOMAIN43_FILE]) {
    const code = readFileSync(filePath, 'utf8');
    const topLevelDecls = [...code.matchAll(/^(?:function|const|let|var)\s+([A-Za-z_$][\w$]*)/gm)].map(m => m[1]);
    assert.ok(topLevelDecls.length > 0);
    for (const name of topLevelDecls) {
      assert.ok(name.endsWith('_'), `Declaración global sin sufijo _ en ${path.basename(filePath)}: ${name}`);
    }
  }
});

test('1) Permisos y diagnóstico inicial (siac43ModelGet): no-admin recibe NOT_FOUND; admin recibe macroestructuras y 61 aspectos protegidos', () => {
  const h = createModel43Harness();
  const admin = h.bootstrapAdmin();
  h.rpcOk('syncPrograms', {}, admin.token);
  const ingId = 'prog-fe7aa937d845b3bd0dead710';

  const coordInv = h.rpcOk('siac43UserInvite', {
    requestId: 'm1-coord', email: 'coord.m1@gmail.com', fullName: 'Coord M1',
    areaId: 'D ING', grants: [{ role: 'coordination', programId: ingId }],
  }, admin.token);
  const coordToken = h.loginDirect('coord.m1@gmail.com', 'sub-m1-coord').session;

  const rep = h.rpcOk('createReport', {
    programId: ingId,
    macrostructureId: 'alta-2025',
    title: 'Informe Diagnóstico M1',
    period: '2026-2',
    reportYear: 2026,
  }, coordToken);

  const authInv = h.rpcOk('siac43UserInvite', {
    requestId: 'm1-auth', email: 'autor.m1@gmail.com', fullName: 'Autor M1',
    areaId: 'DIR', grants: [{ role: 'author', programId: ingId, reportId: rep.id, sectionId: 'p868' }],
  }, admin.token);
  const revInv = h.rpcOk('siac43UserInvite', {
    requestId: 'm1-rev', email: 'revisor.m1@gmail.com', fullName: 'Revisor M1',
    areaId: 'SAC', grants: [{ role: 'reviewer', programId: ingId, reportId: rep.id }],
  }, admin.token);
  assert.ok(coordInv && authInv && revInv);

  const authToken = h.loginDirect('autor.m1@gmail.com', 'sub-m1-auth').session;
  const revToken = h.loginDirect('revisor.m1@gmail.com', 'sub-m1-rev').session;

  for (const token of [coordToken, authToken, revToken]) {
    const denied = h.rpc('siac43ModelGet', {}, token);
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'NOT_FOUND');
  }

  const model = h.rpcOk('siac43ModelGet', {}, admin.token);
  assert.equal(model.revision, 0);
  assert.equal(typeof model.catalogVersion, 'string');
  assert.match(model.baseDigest, /^[0-9a-f]{64}$/);
  assert.ok(Array.isArray(model.macrostructures));
  assert.ok(model.usageStats && typeof model.usageStats === 'object');
  assert.deepEqual(model.pendingReconciliation, { count: 0, items: [] });
  assert.ok(Array.isArray(model.draftTargets));
  assert.ok(Array.isArray(model.history));

  const alta = model.macrostructures.find(m => m.id === 'alta-2025');
  const cond = model.macrostructures.find(m => m.id === 'condiciones-2025');
  assert.ok(alta && cond);
  assert.ok(alta.nodes.some(n => n.id === 'p871-aspecto-1' && n.kind === 'aspect' && n.title === 'Aspecto 1'));
  assert.ok(alta.nodes.some(n => n.id === 'p902-aspecto-2' && n.kind === 'aspect' && n.title === 'Aspecto 2'));
  assert.ok(cond.nodes.some(n => n.id === 'p805-aspecto-1' && n.kind === 'aspect' && n.title === 'Aspecto 1'));

  assert.equal(model.matrix.factors.length, 12);
  assert.equal(model.matrix.characteristics.length, 41);
  assert.equal(model.matrix.aspects.length, 61);
  for (const asp of model.matrix.aspects) {
    assert.equal(asp.origin, 'official');
    assert.equal(asp.deletable, false);
  }
});

test('2) Macroestructuras administrables: update, create + dedup, reorder, toggle con re-anclaje de DocumentAssets, persistencia tras replay y propagación segura con model_updated', () => {
  const h = createModel43Harness();
  const admin = h.bootstrapAdmin();
  h.rpcOk('syncPrograms', {}, admin.token);
  const ingId = 'prog-fe7aa937d845b3bd0dead710';

  const coordInv = h.rpcOk('siac43UserInvite', {
    requestId: 'm2-coord', email: 'coord.m2@gmail.com', fullName: 'Coord M2',
    areaId: 'D ING', grants: [{ role: 'coordination', programId: ingId }],
  }, admin.token);
  const coordToken = h.loginDirect('coord.m2@gmail.com', 'sub-m2-coord').session;

  // Crear informe vivo alta-2025 antes de editar la macroestructura
  const liveReport = h.rpcOk('createReport', {
    programId: ingId,
    macrostructureId: 'alta-2025',
    title: 'Informe Vivo Alta 2025',
    period: '2026-2',
    reportYear: 2026,
  }, coordToken);

  const revInv = h.rpcOk('siac43UserInvite', {
    requestId: 'm2-rev', email: 'rev.m2@gmail.com', fullName: 'Revisor M2',
    areaId: 'SAC', grants: [{ role: 'reviewer', programId: ingId, reportId: liveReport.id }],
  }, admin.token);
  const appInv = h.rpcOk('siac43UserInvite', {
    requestId: 'm2-app', email: 'app.m2@gmail.com', fullName: 'Aprobador M2',
    areaId: 'PLA', grants: [{ role: 'approver', programId: ingId, reportId: liveReport.id }],
  }, admin.token);
  const authInv = h.rpcOk('siac43UserInvite', {
    requestId: 'm2-auth', email: 'autor.m2@gmail.com', fullName: 'Autor M2',
    areaId: 'DIR', grants: [{ role: 'author', programId: ingId, reportId: liveReport.id, sectionId: 'p868' }],
  }, admin.token);
  assert.ok(coordInv && revInv && appInv && authInv);

  const revToken = h.loginDirect('rev.m2@gmail.com', 'sub-m2-rev').session;
  const appToken = h.loginDirect('app.m2@gmail.com', 'sub-m2-app').session;
  const authToken = h.loginDirect('autor.m2@gmail.com', 'sub-m2-auth').session;
  assert.ok(appToken);

  const wf = h.rpcOk('workflowActivate', {
    reportId: liveReport.id,
    reviewerId: revInv.principalId,
    operationId: uuid(2001),
  }, coordToken);

  const assignRes = h.rpcOk('siac43AssignMatrix', {
    reportId: liveReport.id,
    editionId: wf.editionId,
    expectedRevision: wf.revision,
    operationId: uuid(2002),
    assignments: [
      { sectionId: 'p871', assignees: [authInv.principalId], dueDate: '2027-03-10', areaId: 'DIR', aspectIds: ['ASP-01'] },
      { sectionId: 'p871-aspecto-1', assignees: [authInv.principalId], dueDate: '2027-03-10', areaId: 'DIR', aspectIds: ['ASP-01'] },
      { sectionId: 'p902', assignees: [authInv.principalId], dueDate: '2027-03-12', areaId: 'DIR', aspectIds: ['ASP-02'] },
    ],
  }, coordToken);

  const repBefore = h.rpcOk('getReport', { reportId: liveReport.id }, authToken);
  const p871Asp1 = repBefore.sections.find(s => s.id === 'p871-aspecto-1');
  const p902Asp1 = repBefore.sections.find(s => s.id === 'p902-aspecto-1');

  // Guardar contenido en p871-aspecto-1 y en p902-aspecto-1
  const save1 = h.rpcOk('saveContent', {
    reportId: liveReport.id,
    editionId: wf.editionId,
    expectedRevision: assignRes.revision,
    operationId: uuid(2003),
    sectionId: 'p871-aspecto-1',
    revision: p871Asp1.revision,
    content: 'Contenido diligenciado de p871-aspecto-1 que debe conservarse.',
  }, authToken);
  const save2 = h.rpcOk('saveContent', {
    reportId: liveReport.id,
    editionId: wf.editionId,
    expectedRevision: save1.revision,
    operationId: uuid(2004),
    sectionId: 'p902-aspecto-1',
    revision: p902Asp1.revision,
    content: 'Contenido enviado a revisión en p902-aspecto-1.',
  }, authToken);

  // Enviar edición 1 y devolverla para dejar una edición congelada (snapshot) + edición 2 viva en Devuelto
  const sub1 = h.rpcOk('workflowTransition', {
    reportId: liveReport.id,
    editionId: wf.editionId,
    expectedRevision: save2.revision,
    operationId: uuid(2005),
    transition: 'submit',
  }, coordToken);
  const ret1 = h.rpcOk('workflowTransition', {
    reportId: liveReport.id,
    editionId: sub1.editionId,
    expectedRevision: sub1.revision,
    operationId: uuid(2006),
    transition: 'return',
    observation: 'Devolución para pruebas de edición congelada.',
  }, revToken);

  // Marcar p902-aspecto-1 en 'en_revision' y dejar p871-aspecto-1 en 'en_elaboracion'
  const dec1 = h.rpcOk('siac43SectionDecision', {
    reportId: liveReport.id,
    editionId: ret1.editionId,
    expectedRevision: ret1.revision,
    operationId: uuid(2007),
    sectionId: 'p902-aspecto-1',
    status: 'en_revision',
  }, authToken);
  const dec2 = h.rpcOk('siac43SectionDecision', {
    reportId: liveReport.id,
    editionId: ret1.editionId,
    expectedRevision: dec1.revision,
    operationId: uuid(2008),
    sectionId: 'p871-aspecto-1',
    status: 'en_elaboracion',
  }, authToken);
  assert.ok(dec2.revision > 0);

  // 2a) macroAspectUpdate en p871-aspecto-1
  const m0 = h.rpcOk('siac43ModelGet', {}, admin.token);
  // ASP-01: dos secciones asignadas, dos entradas de historial y dos secciones congeladas.
  assert.equal(m0.usageStats.matrixAspects['ASP-01'], 6);
  const u1 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(2101),
    expectedModelRevision: m0.revision,
    targetLayer: 'macro',
    mutationAction: 'macroAspectUpdate',
    macrostructureId: 'alta-2025',
    nodeId: 'p871-aspecto-1',
    title: 'Coherencia del PEP con el PEI',
    guidance: 'Guía institucional actualizada para el PEP.',
    defaultAreaIds: ['PLA', 'D ING'],
    defaultAssigneeKeys: [authInv.principalId],
  }, admin.token);
  assert.equal(u1.revision, 1);

  // 2b) macroAspectCreate en p871 y en p902 + rechazo de duplicado normalizado
  const c1 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(2102),
    expectedModelRevision: u1.revision,
    targetLayer: 'macro',
    mutationAction: 'macroAspectCreate',
    macrostructureId: 'alta-2025',
    parentId: 'p871',
    title: 'Evaluación periódica del PEP',
    guidance: 'Evidencias de revisión curricular del PEP.',
    defaultAreaIds: ['SAC'],
    defaultAssigneeKeys: [],
  }, admin.token);
  assert.ok(c1.nodeId && c1.nodeId.startsWith('p871-'));

  const dupMacro = h.rpc('siac43ModelMutate', {
    operationId: uuid(2103),
    expectedModelRevision: c1.revision,
    targetLayer: 'macro',
    mutationAction: 'macroAspectCreate',
    macrostructureId: 'alta-2025',
    parentId: 'p871',
    title: '  evaluacion   periodica del pep ',
    guidance: 'Duplicado con tildes y espacios',
  }, admin.token);
  assert.equal(dupMacro.ok, false);
  assert.equal(dupMacro.error.code, 'CONFLICT');

  const c2 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(2104),
    expectedModelRevision: c1.revision,
    targetLayer: 'macro',
    mutationAction: 'macroAspectCreate',
    macrostructureId: 'alta-2025',
    parentId: 'p902',
    title: 'Pertinencia regional emergente',
    guidance: 'Nuevo aspecto de pertinencia.',
  }, admin.token);
  assert.ok(c2.nodeId && c2.nodeId.startsWith('p902-'));

  // 2c) macroAspectReorder en p902
  const r1 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(2105),
    expectedModelRevision: c2.revision,
    targetLayer: 'macro',
    mutationAction: 'macroAspectReorder',
    macrostructureId: 'alta-2025',
    parentId: 'p902',
    orderedNodeIds: [c2.nodeId, 'p902-aspecto-3', 'p902-aspecto-2', 'p902-aspecto-1'],
  }, admin.token);
  assert.equal(r1.revision, c2.revision + 1);

  const listAfter = h.rpcOk('list', {}, coordToken);
  const altaSummary = listAfter.macrostructures.find(m => m.id === 'alta-2025');
  assert.equal(altaSummary.sectionCount, 188);

  const newAltaReport = h.rpcOk('createReport', {
    programId: ingId,
    macrostructureId: 'alta-2025',
    title: 'Nuevo Alta Post Modelo',
    period: '2026-2',
    reportYear: 2026,
  }, coordToken);
  const newAltaView = h.rpcOk('getReport', { reportId: newAltaReport.id }, coordToken);
  const p902Kids = newAltaView.sections.filter(s => s.parentId === 'p902').map(s => s.id);
  assert.deepEqual(p902Kids, [c2.nodeId, 'p902-aspecto-3', 'p902-aspecto-2', 'p902-aspecto-1']);

  // 2d) macroAspectToggle en p805-aspecto-1 (condiciones-2025, ancla de Tabla 11 en DocumentAssets.gs)
  const t1 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(2106),
    expectedModelRevision: r1.revision,
    targetLayer: 'macro',
    mutationAction: 'macroAspectToggle',
    macrostructureId: 'condiciones-2025',
    nodeId: 'p805-aspecto-1',
    active: false,
  }, admin.token);
  const condReport = h.rpcOk('createReport', {
    programId: ingId,
    macrostructureId: 'condiciones-2025',
    title: 'Condiciones Sin p805-aspecto-1',
    period: '2026-2',
    reportYear: 2026,
  }, coordToken);
  const condView = h.rpcOk('getReport', { reportId: condReport.id }, coordToken);
  assert.equal(condView.sections.some(s => s.id === 'p805-aspecto-1'), false);
  const p805Sec = condView.sections.find(s => s.id === 'p805');
  const p803Sec = condView.sections.find(s => s.id === 'p803');
  assert.ok(p805Sec && p803Sec);
  assert.equal(p803Sec.tableTemplates[0].anchorId, 'p805', 'Tabla 11 debe re-anclarse a parentId p805');

  // 2e) Propagación segura sobre el borrador vivo sin tocar sección en_revision, content previo ni edición congelada
  const propRes = h.rpcOk('siac43ModelPropagateDrafts', {
    operationId: uuid(2107),
    expectedModelRevision: t1.revision,
    macrostructureId: 'alta-2025',
    reportIds: [liveReport.id],
  }, admin.token);
  assert.equal(propRes.updatedReportCount, 1);

  const liveAfterProp = h.rpcOk('getReport', { reportId: liveReport.id }, coordToken);
  const prop871Asp1 = liveAfterProp.sections.find(s => s.id === 'p871-aspecto-1');
  assert.equal(prop871Asp1.title, 'Coherencia del PEP con el PEI');
  assert.equal(prop871Asp1.guidance, 'Guía institucional actualizada para el PEP.');
  assert.equal(prop871Asp1.content, 'Contenido diligenciado de p871-aspecto-1 que debe conservarse.');
  assert.deepEqual(prop871Asp1.assignees.map(a => a.id), [authInv.principalId]);

  const prop871New = liveAfterProp.sections.find(s => s.id === c1.nodeId);
  assert.ok(prop871New, 'El nuevo aspecto creado debe agregarse al borrador vivo');
  assert.equal(prop871New.title, 'Evaluación periódica del PEP');

  const prop902Asp1 = liveAfterProp.sections.find(s => s.id === 'p902-aspecto-1');
  assert.equal(prop902Asp1.title, 'Aspecto 1', 'Sección en en_revision no debe alterarse');
  assert.equal(prop902Asp1.content, 'Contenido enviado a revisión en p902-aspecto-1.');

  const frozenAfterProp = h.rpcOk('workflowReadEdition', {
    reportId: liveReport.id,
    editionId: sub1.editionId,
  }, coordToken);
  const frozen871Asp1 = frozenAfterProp.sections.find(s => s.id === 'p871-aspecto-1');
  assert.equal(frozen871Asp1.title, 'Aspecto 1', 'Edición congelada no debe modificarse');
  assert.equal(frozenAfterProp.sections.some(s => s.id === c1.nodeId), false);

  // Notificación model_updated al responsable y coordinación
  const coordNotes = h.rpcOk('siac43NotificationsList', {}, coordToken);
  const authNotes = h.rpcOk('siac43NotificationsList', {}, authToken);
  assert.ok(coordNotes.notifications.some(n => n.type === 'model_updated'));
  assert.ok(authNotes.notifications.some(n => n.type === 'model_updated'));

  // 2f) Persistencia real tras recarga completa de VM desde SIAC_EVENTS / SIAC_EVENTS_V4
  const hReloaded = h.reloadVm();
  const modelReloaded = hReloaded.rpcOk('siac43ModelGet', {}, admin.token);
  assert.equal(modelReloaded.revision, propRes.revision);
  const altaReloaded = modelReloaded.macrostructures.find(m => m.id === 'alta-2025');
  assert.equal(altaReloaded.nodes.find(n => n.id === 'p871-aspecto-1').title, 'Coherencia del PEP con el PEI');
  assert.ok(altaReloaded.nodes.some(n => n.id === c1.nodeId));
  assert.ok(modelReloaded.history.length >= 5);
});

test('3) Matriz institucional Acuerdo 01: update, create (ASP-EXT-001+), reorder, toggle, protección no destructiva y límite >61 eliminado', () => {
  const h = createModel43Harness();
  const admin = h.bootstrapAdmin();
  h.rpcOk('syncPrograms', {}, admin.token);
  const ingId = 'prog-fe7aa937d845b3bd0dead710';

  const coordInv = h.rpcOk('siac43UserInvite', {
    requestId: 'm3-coord', email: 'coord.m3@gmail.com', fullName: 'Coord M3',
    areaId: 'D ING', grants: [{ role: 'coordination', programId: ingId }],
  }, admin.token);
  const coordToken = h.loginDirect('coord.m3@gmail.com', 'sub-m3-coord').session;

  const report = h.rpcOk('createReport', {
    programId: ingId,
    macrostructureId: 'alta-2025',
    title: 'Informe Matriz Extensible',
    period: '2026-2',
    reportYear: 2026,
  }, coordToken);

  const revInv = h.rpcOk('siac43UserInvite', {
    requestId: 'm3-rev', email: 'rev.m3@gmail.com', fullName: 'Rev M3',
    areaId: 'SAC', grants: [{ role: 'reviewer', programId: ingId, reportId: report.id }],
  }, admin.token);
  const appInv = h.rpcOk('siac43UserInvite', {
    requestId: 'm3-app', email: 'app.m3@gmail.com', fullName: 'App M3',
    areaId: 'PLA', grants: [{ role: 'approver', programId: ingId, reportId: report.id }],
  }, admin.token);
  const authInv = h.rpcOk('siac43UserInvite', {
    requestId: 'm3-auth', email: 'autor.m3@gmail.com', fullName: 'Autor M3',
    areaId: 'DIR', grants: [{ role: 'author', programId: ingId, reportId: report.id, sectionId: 'p868' }],
  }, admin.token);
  assert.ok(coordInv && revInv && appInv && authInv);

  const revToken = h.loginDirect('rev.m3@gmail.com', 'sub-m3-rev').session;
  const appToken = h.loginDirect('app.m3@gmail.com', 'sub-m3-app').session;
  const authToken = h.loginDirect('autor.m3@gmail.com', 'sub-m3-auth').session;
  assert.ok(revToken && appToken);
  const wf = h.rpcOk('workflowActivate', {
    reportId: report.id,
    reviewerId: revInv.principalId,
    operationId: uuid(3001),
  }, coordToken);

  const m0 = h.rpcOk('siac43ModelGet', {}, admin.token);
  const officialAsp1 = m0.matrix.aspects.find(a => a.code === 'ASP-01');
  const origOfficialText = officialAsp1.text;

  // 3a) matrixAspectUpdate sobre ASP-01 conservando officialText y origin: 'official'
  const u1 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(3101),
    expectedModelRevision: m0.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectUpdate',
    aspectCode: 'ASP-01',
    text: 'Evalúa coherencia misional ajustada institucionalmente.',
    leadAreas: ['DIR', 'PLA', 'SAC'],
    supportAreas: ['D ING', 'INV'],
    recommendationIds: ['C-01', 'C-02'],
    suggestedAssignees: [authInv.principalId],
  }, admin.token);

  const m1 = h.rpcOk('siac43ModelGet', {}, admin.token);
  const editedAsp1 = m1.matrix.aspects.find(a => a.code === 'ASP-01');
  assert.equal(editedAsp1.text, 'Evalúa coherencia misional ajustada institucionalmente.');
  assert.equal(editedAsp1.officialText, origOfficialText);
  assert.equal(editedAsp1.origin, 'official');
  assert.equal(editedAsp1.deletable, false);
  assert.deepEqual(editedAsp1.leadAreas, ['DIR', 'PLA', 'SAC']);
  assert.deepEqual(editedAsp1.recommendationIds, ['C-01', 'C-02']);

  // 3b) matrixAspectCreate (ASP-EXT-001, ASP-EXT-002, ASP-EXT-003) + rechazo de duplicado normalizado
  const c1 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(3102),
    expectedModelRevision: u1.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectCreate',
    characteristicCode: 'CH-01',
    text: 'Articulación estratégica con ODS del territorio',
    leadAreas: ['PLA'],
    supportAreas: ['EXT'],
    recommendationIds: ['C-03'],
    suggestedAssignees: [authInv.principalId],
  }, admin.token);
  assert.equal(c1.aspectCode, 'ASP-EXT-001');

  const dupMatrix = h.rpc('siac43ModelMutate', {
    operationId: uuid(3103),
    expectedModelRevision: c1.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectCreate',
    characteristicCode: 'CH-01',
    text: '  ARTICULACION   estrategica con ods del territorio ',
  }, admin.token);
  assert.equal(dupMatrix.ok, false);
  assert.equal(dupMatrix.error.code, 'CONFLICT');

  const c2 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(3104),
    expectedModelRevision: c1.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectCreate',
    characteristicCode: 'CH-01',
    text: 'Seguimiento a indicadores misionales de impacto',
  }, admin.token);
  assert.equal(c2.aspectCode, 'ASP-EXT-002');

  const c3 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(3105),
    expectedModelRevision: c2.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectCreate',
    characteristicCode: 'CH-01',
    text: 'Aspecto temporal sin uso para borrado limpio',
  }, admin.token);
  assert.equal(c3.aspectCode, 'ASP-EXT-003');

  // 3c) matrixAspectReorder dentro de CH-01
  const r1 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(3106),
    expectedModelRevision: c3.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectReorder',
    characteristicCode: 'CH-01',
    orderedAspectCodes: ['ASP-EXT-002', 'ASP-EXT-001', 'ASP-01', 'ASP-EXT-003'],
  }, admin.token);
  const m2 = h.rpcOk('siac43ModelGet', {}, admin.token);
  const ch01Codes = m2.matrix.aspects.filter(a => a.characteristicCode === 'CH-01').map(a => a.code);
  assert.deepEqual(ch01Codes, ['ASP-EXT-002', 'ASP-EXT-001', 'ASP-01', 'ASP-EXT-003']);

  // 3d) Protección no destructiva:
  // - 61 oficiales no se pueden eliminar
  const delOfficial = h.rpc('siac43ModelMutate', {
    operationId: uuid(3107),
    expectedModelRevision: r1.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectDeleteCustom',
    aspectCode: 'ASP-01',
  }, admin.token);
  assert.equal(delOfficial.ok, false);
  assert.ok(['FORBIDDEN', 'CONFLICT'].includes(delOfficial.error.code));

  // - Custom con usageCount === 0 SÍ se puede eliminar
  const delUnused = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(3108),
    expectedModelRevision: r1.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectDeleteCustom',
    aspectCode: 'ASP-EXT-003',
  }, admin.token);

  // 3e) Asignación y sincronización con >61 aspectos totales (62 aspectos: ASP-01..ASP-61 + ASP-EXT-001)
  const all62Codes = [
    ...Array.from({ length: 61 }, (_, i) => `ASP-${String(i + 1).padStart(2, '0')}`),
    'ASP-EXT-001',
  ];
  const assign62 = h.rpcOk('siac43AssignMatrix', {
    reportId: report.id,
    editionId: wf.editionId,
    expectedRevision: wf.revision,
    operationId: uuid(3002),
    assignments: [
      { sectionId: 'p868', assignees: [authInv.principalId], dueDate: '2027-03-15', areaId: 'DIR', aspectIds: all62Codes },
    ],
  }, coordToken);

  const syncExt = h.rpcOk('siac43SyncMatrixToReport', {
    reportId: report.id,
    editionId: wf.editionId,
    expectedRevision: assign62.revision,
    operationId: uuid(3003),
    matrixFactorId: 'F1',
    targetSectionId: 'p871-aspecto-1',
    mode: 'append',
    aspectEntries: [
      { aspectId: 'ASP-EXT-001', content: 'Evidencia del aspecto extendido ASP-EXT-001.', references: ['Acuerdo 01 Ext'] },
    ],
  }, authToken);
  assert.ok(syncExt.aspectIds.includes('ASP-EXT-001'));

  // - Custom con usageCount > 0 NO se puede eliminar
  const delUsed = h.rpc('siac43ModelMutate', {
    operationId: uuid(3109),
    expectedModelRevision: delUnused.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectDeleteCustom',
    aspectCode: 'ASP-EXT-001',
  }, admin.token);
  assert.equal(delUsed.ok, false);
  assert.ok(['CONFLICT', 'FORBIDDEN'].includes(delUsed.error.code));

  // 3f) matrixAspectToggle: desactivar ASP-EXT-001; histórico + myWorkspace siguen funcionando, nuevas asignaciones lo rechazan
  const togOff = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(3110),
    expectedModelRevision: delUnused.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectToggle',
    aspectCode: 'ASP-EXT-001',
    active: false,
  }, admin.token);
  assert.ok(togOff.revision > delUnused.revision);

  const wsAuth = h.rpcOk('siac43MyWorkspace', {}, authToken);
  assert.ok(wsAuth.myTasks.some(t => t.matrixAspectIds.includes('ASP-EXT-001')));

  const assignInactive = h.rpc('siac43AssignMatrix', {
    reportId: report.id,
    editionId: wf.editionId,
    expectedRevision: syncExt.revision,
    operationId: uuid(3004),
    assignments: [
      { sectionId: 'p902', assignees: [authInv.principalId], dueDate: '2027-03-18', areaId: 'DIR', aspectIds: ['ASP-EXT-001'] },
    ],
  }, coordToken);
  assert.equal(assignInactive.ok, false);
  assert.ok(['CONFLICT', 'INVALID_INPUT'].includes(assignInactive.error.code));
});

test('4) Conciliación explícita ante actualización del catálogo base (keep_admin, adopt_official, merge), CAS e idempotencia', () => {
  const h = createModel43Harness();
  const admin = h.bootstrapAdmin();

  const m0 = h.rpcOk('siac43ModelGet', {}, admin.token);

  // Editar ASP-01, ASP-02 y ASP-03 para probar keep_admin, adopt_official y merge
  const e1 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(4101),
    expectedModelRevision: m0.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectUpdate',
    aspectCode: 'ASP-01',
    text: 'Texto administrativo ASP-01',
  }, admin.token);
  const e2 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(4102),
    expectedModelRevision: e1.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectUpdate',
    aspectCode: 'ASP-02',
    text: 'Texto administrativo ASP-02',
  }, admin.token);
  const e3 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(4103),
    expectedModelRevision: e2.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectUpdate',
    aspectCode: 'ASP-03',
    text: 'Texto administrativo ASP-03',
  }, admin.token);

  // CAS: expectedModelRevision obsoleto -> CONFLICT
  const staleCas = h.rpc('siac43ModelMutate', {
    operationId: uuid(4104),
    expectedModelRevision: e1.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectUpdate',
    aspectCode: 'ASP-04',
    text: 'No debe aplicar',
  }, admin.token);
  assert.equal(staleCas.ok, false);
  assert.equal(staleCas.error.code, 'CONFLICT');

  // Idempotencia: mismo operationId + mismo payload -> replayed: true
  const replaySame = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(4103),
    expectedModelRevision: e2.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectUpdate',
    aspectCode: 'ASP-03',
    text: 'Texto administrativo ASP-03',
  }, admin.token);
  assert.equal(replaySame.replayed, true);

  // Idempotencia: mismo operationId + distinto payload -> CONFLICT
  const replayDiff = h.rpc('siac43ModelMutate', {
    operationId: uuid(4103),
    expectedModelRevision: e2.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectUpdate',
    aspectCode: 'ASP-03',
    text: 'Otro texto distinto',
  }, admin.token);
  assert.equal(replayDiff.ok, false);
  assert.equal(replayDiff.error.code, 'CONFLICT');

  // Simular actualización del catálogo base modificando textos oficiales de ASP-01, ASP-02 y ASP-03 en siac43MatrixData_
  vm.runInContext(`
    const _origMatrixDataForTest_ = siac43MatrixData_;
    siac43MatrixData_ = function() {
      const data = _origMatrixDataForTest_();
      for (const asp of data.aspects) {
        if (asp.code === 'ASP-01') asp.text = 'Nuevo texto oficial v2027 para ASP-01';
        if (asp.code === 'ASP-02') asp.text = 'Nuevo texto oficial v2027 para ASP-02';
        if (asp.code === 'ASP-03') asp.text = 'Nuevo texto oficial v2027 para ASP-03';
      }
      return data;
    };
  `, h.ctx);

  const diverged = h.rpcOk('siac43ModelGet', {}, admin.token);
  assert.equal(diverged.pendingReconciliation.count, 3);
  assert.equal(diverged.matrix.aspects.find(a => a.code === 'ASP-01').text, 'Texto administrativo ASP-01', 'No debe sobrescribir cambio administrativo');
  assert.equal(diverged.matrix.aspects.find(a => a.code === 'ASP-02').text, 'Texto administrativo ASP-02');
  assert.equal(diverged.matrix.aspects.find(a => a.code === 'ASP-03').text, 'Texto administrativo ASP-03');

  // Resolver: keep_admin en ASP-01, adopt_official en ASP-02, merge en ASP-03
  const rec1 = h.rpcOk('siac43ModelReconcile', {
    operationId: uuid(4201),
    expectedModelRevision: diverged.revision,
    targetLayer: 'matrix',
    targetId: 'ASP-01',
    decision: 'keep_admin',
  }, admin.token);
  const rec2 = h.rpcOk('siac43ModelReconcile', {
    operationId: uuid(4202),
    expectedModelRevision: rec1.revision,
    targetLayer: 'matrix',
    targetId: 'ASP-02',
    decision: 'adopt_official',
  }, admin.token);
  const rec3 = h.rpcOk('siac43ModelReconcile', {
    operationId: uuid(4203),
    expectedModelRevision: rec2.revision,
    targetLayer: 'matrix',
    targetId: 'ASP-03',
    decision: 'merge',
    merged: { text: 'Texto conciliado ASP-03 (admin + oficial v2027)' },
  }, admin.token);

  const clean = h.rpcOk('siac43ModelGet', {}, admin.token);
  assert.deepEqual(clean.pendingReconciliation, { count: 0, items: [] });
  assert.equal(clean.matrix.aspects.find(a => a.code === 'ASP-01').text, 'Texto administrativo ASP-01');
  assert.equal(clean.matrix.aspects.find(a => a.code === 'ASP-02').text, 'Nuevo texto oficial v2027 para ASP-02');
  assert.equal(clean.matrix.aspects.find(a => a.code === 'ASP-03').text, 'Texto conciliado ASP-03 (admin + oficial v2027)');
  assert.ok(clean.history.some(item => item.action === 'reconcile' && item.targetId === 'ASP-03'));
});

test('5) [ALTO #1] siac43MyWorkspace omite metadatos administrativos para no-admin y sanitiza textos con siacGmailText_', () => {
  const h = createModel43Harness();
  const admin = h.bootstrapAdmin();
  h.rpcOk('syncPrograms', {}, admin.token);
  const ingId = 'prog-fe7aa937d845b3bd0dead710';

  const coordInv = h.rpcOk('siac43UserInvite', {
    requestId: 'm5-coord', email: 'coord.m5@gmail.com', fullName: 'Coord M5',
    areaId: 'D ING', grants: [{ role: 'coordination', programId: ingId }],
  }, admin.token);
  const coordToken = h.loginDirect('coord.m5@gmail.com', 'sub-m5-coord').session;

  const rep = h.rpcOk('createReport', {
    programId: ingId,
    macrostructureId: 'alta-2025',
    title: 'Informe Sanitización M5',
    period: '2026-2',
    reportYear: 2026,
  }, coordToken);

  const authInv = h.rpcOk('siac43UserInvite', {
    requestId: 'm5-auth', email: 'autor.m5@gmail.com', fullName: 'Autor M5',
    areaId: 'DIR', grants: [{ role: 'author', programId: ingId, reportId: rep.id, sectionId: 'p868' }],
  }, admin.token);
  const readerInv = h.rpcOk('siac43UserInvite', {
    requestId: 'm5-reader', email: 'lector.m5@gmail.com', fullName: 'Lector M5',
    areaId: 'SAC', grants: [{ role: 'reader', programId: ingId, reportId: rep.id }],
  }, admin.token);
  assert.ok(coordInv && authInv && readerInv);

  const authToken = h.loginDirect('autor.m5@gmail.com', 'sub-m5-auth').session;
  const readerToken = h.loginDirect('lector.m5@gmail.com', 'sub-m5-reader').session;

  const custodySpreadsheetId = h.props.get('SIAC_GMAIL_SPREADSHEET_ID');
  const m0 = h.rpcOk('siac43ModelGet', {}, admin.token);
  const u1 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(5101),
    expectedModelRevision: m0.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectUpdate',
    aspectCode: 'ASP-01',
    text: `Texto actualizado con custodia ${custodySpreadsheetId} que debe redactarse.`,
    suggestedAssignees: [authInv.principalId],
  }, admin.token);
  const c1 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(5102),
    expectedModelRevision: u1.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectCreate',
    characteristicCode: 'CH-01',
    text: `Aspecto custom con ID ${custodySpreadsheetId} oculto.`,
    suggestedAssignees: [authInv.principalId],
  }, admin.token);
  assert.ok(c1.aspectCode);

  for (const token of [authToken, readerToken]) {
    const ws = h.rpcOk('siac43MyWorkspace', {}, token);
    assert.ok(ws.catalog && ws.catalog.matrix && Array.isArray(ws.catalog.matrix.aspects));
    for (const asp of ws.catalog.matrix.aspects) {
      for (const forbiddenKey of [
        'suggestedAssignees', 'usageCount', 'deletable', 'customized',
        'officialText', 'createdBy', 'createdAt', 'updatedBy', 'updatedAt',
      ]) {
        assert.equal(Object.prototype.hasOwnProperty.call(asp, forbiddenKey), false,
          `No-admin no debe recibir ${forbiddenKey} en catalog.matrix.aspects`);
      }
      assert.equal(asp.text.includes(custodySpreadsheetId), false, 'spreadsheetId debe redactarse en aspect.text');
    }
    const asp1 = ws.catalog.matrix.aspects.find(a => a.code === 'ASP-01');
    assert.ok(asp1);
    assert.match(asp1.text, /\[identificador omitido\]|Texto actualizado con custodia/);
    assert.equal(asp1.text.includes(custodySpreadsheetId), false);
    for (const macro of ws.catalog.macrostructures) {
      assert.deepEqual(Object.keys(macro).sort(), ['id', 'sectionCount', 'title', 'year']);
    }
  }

  // Admin sí conserva la vista administrativa en siac43MyWorkspace cuando corresponde
  const wsAdmin = h.rpcOk('siac43MyWorkspace', {}, admin.token);
  const adminAsp1 = wsAdmin.catalog.matrix.aspects.find(a => a.code === 'ASP-01');
  assert.ok(Array.isArray(adminAsp1.suggestedAssignees));
  assert.equal(typeof adminAsp1.usageCount, 'number');
  assert.equal(typeof adminAsp1.officialText, 'string');
  assert.equal(adminAsp1.text.includes(custodySpreadsheetId), false, 'Incluso admin recibe texto sanitizado por siacGmailText_');
});

test('6) [ALTO #2] Desacoplar siacReplay_ de catálogo base vivo futuro y soportar conciliación MISSING (keep_admin, adopt_official, merge)', () => {
  const h = createModel43Harness();
  const admin = h.bootstrapAdmin();
  const m0 = h.rpcOk('siac43ModelGet', {}, admin.token);

  // Grabar eventos históricos con el catálogo base actual:
  // 1) macroAspectReorder en p902
  const rMacro = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(6101),
    expectedModelRevision: m0.revision,
    targetLayer: 'macro',
    mutationAction: 'macroAspectReorder',
    macrostructureId: 'alta-2025',
    parentId: 'p902',
    orderedNodeIds: ['p902-aspecto-3', 'p902-aspecto-2', 'p902-aspecto-1'],
  }, admin.token);

  // 2) matrixAspectCreate en CH-01 (con texto que luego colisionará en catálogo base futuro)
  const cMat = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(6102),
    expectedModelRevision: rMacro.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectCreate',
    characteristicCode: 'CH-01',
    text: 'Aspecto histórico que luego aparece en catálogo oficial futuro',
  }, admin.token);

  // 3) matrixAspectReorder en CH-01 (incluyendo ASP-01 y ASP-EXT-001)
  const rMat = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(6103),
    expectedModelRevision: cMat.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectReorder',
    characteristicCode: 'CH-01',
    orderedAspectCodes: [cMat.aspectCode, 'ASP-01'],
  }, admin.token);

  // 4) matrixAspectUpdate sobre ASP-01, ASP-02 y ASP-03 (ASP-01..03 serán retirados en catálogo base futuro -> MISSING)
  const uAsp1 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(6104),
    expectedModelRevision: rMat.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectUpdate',
    aspectCode: 'ASP-01',
    text: 'Override histórico ASP-01 (luego MISSING)',
  }, admin.token);
  const uAsp2 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(6105),
    expectedModelRevision: uAsp1.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectUpdate',
    aspectCode: 'ASP-02',
    text: 'Override histórico ASP-02 (luego MISSING)',
  }, admin.token);
  const uAsp3 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(6106),
    expectedModelRevision: uAsp2.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectUpdate',
    aspectCode: 'ASP-03',
    text: 'Override histórico ASP-03 (luego MISSING)',
  }, admin.token);
  assert.equal(uAsp3.revision, 6);

  // Simular recarga de VM con un catálogo base futuro donde:
  // - macro: se retira p902-aspecto-2 y se agrega p902-aspecto-4 nuevo en p902
  // - matrix: se retiran ASP-01, ASP-02, ASP-03 ('MISSING'), se agrega ASP-99 en CH-01 con el texto colisionante
  const hFuture = h.reloadVm();
  vm.runInContext(`
    const _origCatFuture_ = siacCatalog_;
    siacCatalog_ = function() {
      const cat = _origCatFuture_();
      return cat.map(t => {
        if (t.id !== 'alta-2025') return t;
        const nodes = t.nodes.filter(n => n.id !== 'p902-aspecto-2');
        const idx = nodes.findIndex(n => n.id === 'p902-aspecto-3');
        nodes.splice(idx + 1, 0, {
          id: 'p902-aspecto-4',
          parentId: 'p902',
          title: 'Aspecto 4 oficial futuro',
          kind: 'aspect',
        });
        return { ...t, nodes };
      });
    };
    const _origMatFuture_ = siac43MatrixData_;
    siac43MatrixData_ = function() {
      const data = _origMatFuture_();
      const ch01 = data.characteristics.find(c => c.code === 'CH-01');
      data.aspects = data.aspects.filter(a => a.code !== 'ASP-01' && a.code !== 'ASP-02' && a.code !== 'ASP-03');
      data.aspects.unshift({
        number: 99,
        code: 'ASP-99',
        factorNumber: 1,
        factorCode: 'F1',
        factorName: 'Identidad institucional',
        characteristicNumber: ch01.number,
        characteristicName: ch01.name,
        text: 'Aspecto histórico que luego aparece en catálogo oficial futuro',
        areaRoles: { DIR: 'L' },
        leadAreas: ['DIR'],
        supportAreas: [],
        recommendationIds: [],
        recommendationCount: 0,
      });
      return data;
    };
  `, hFuture.ctx);

  // siacReplay_ debe reproducir todos los eventos históricos sin fallar
  const futureModel = hFuture.rpcOk('siac43ModelGet', {}, admin.token);
  assert.equal(futureModel.revision, 6);

  // Orden en macro p902: primero los existentes del orden guardado (p902-aspecto-3, p902-aspecto-1) y al final p902-aspecto-4 nuevo
  const p902Kids = futureModel.macrostructures
    .find(m => m.id === 'alta-2025').nodes
    .filter(n => n.parentId === 'p902' && n.kind === 'aspect')
    .map(n => n.id);
  assert.deepEqual(p902Kids, ['p902-aspecto-3', 'p902-aspecto-1', 'p902-aspecto-4']);

  // Orden en matrix CH-01: primero ASP-EXT-001 (presente) ignorando ASP-01 retirado, y al final ASP-99 nuevo
  const ch01Codes = futureModel.matrix.aspects
    .filter(a => a.characteristicCode === 'CH-01')
    .map(a => a.code);
  assert.deepEqual(ch01Codes, [cMat.aspectCode, 'ASP-99']);

  // Los 3 overrides retirados figuran en pendingReconciliation con currentBaseDigest === 'MISSING'
  assert.equal(futureModel.pendingReconciliation.count, 3);
  for (const code of ['ASP-01', 'ASP-02', 'ASP-03']) {
    const item = futureModel.pendingReconciliation.items.find(i => i.targetId === code);
    assert.ok(item, `Debe detectar divergencia MISSING para ${code}`);
    assert.equal(item.currentBaseDigest, 'MISSING');
  }

  // Resolver los 3 MISSING con keep_admin, adopt_official y merge
  const rKeep = hFuture.rpcOk('siac43ModelReconcile', {
    operationId: uuid(6201),
    expectedModelRevision: futureModel.revision,
    targetLayer: 'matrix',
    targetId: 'ASP-01',
    decision: 'keep_admin',
  }, admin.token);
  const rAdopt = hFuture.rpcOk('siac43ModelReconcile', {
    operationId: uuid(6202),
    expectedModelRevision: rKeep.revision,
    targetLayer: 'matrix',
    targetId: 'ASP-02',
    decision: 'adopt_official',
  }, admin.token);
  const rMerge = hFuture.rpcOk('siac43ModelReconcile', {
    operationId: uuid(6203),
    expectedModelRevision: rAdopt.revision,
    targetLayer: 'matrix',
    targetId: 'ASP-03',
    decision: 'merge',
    merged: { text: 'Texto conciliado para ASP-03 retirado de base' },
  }, admin.token);

  const afterRec = hFuture.rpcOk('siac43ModelGet', {}, admin.token);
  assert.deepEqual(afterRec.pendingReconciliation, { count: 0, items: [] });
  assert.equal(afterRec.revision, rMerge.revision);

  // Verificar estado interno de overrides tras conciliación MISSING y replay completo de siac43ModelReconcile
  const ovCheck = vm.runInContext(`
    siacGmailRuntime_().journalTransaction(events => {
      const s = siacReplay_(events);
      return {
        asp1: s.model43.matrix.overrides.get('ASP-01') || null,
        asp2: s.model43.matrix.overrides.has('ASP-02'),
        asp3: s.model43.matrix.overrides.get('ASP-03') || null,
      };
    })
  `, hFuture.ctx);
  assert.equal(ovCheck.asp1.baseItemDigest, 'MISSING');
  assert.equal(ovCheck.asp1.text, 'Override histórico ASP-01 (luego MISSING)');
  assert.equal(ovCheck.asp2, false);
  assert.equal(ovCheck.asp3.baseItemDigest, 'MISSING');
  assert.equal(ovCheck.asp3.text, 'Texto conciliado para ASP-03 retirado de base');

  // Re-aplicar replay completo en una VM nueva con el catálogo futuro (incluyendo los eventos siac43ModelReconcile)
  const hFuture2 = hFuture.reloadVm();
  vm.runInContext(`
    const _origCatFuture2_ = siacCatalog_;
    siacCatalog_ = function() {
      const cat = _origCatFuture2_();
      return cat.map(t => {
        if (t.id !== 'alta-2025') return t;
        const nodes = t.nodes.filter(n => n.id !== 'p902-aspecto-2');
        const idx = nodes.findIndex(n => n.id === 'p902-aspecto-3');
        nodes.splice(idx + 1, 0, {
          id: 'p902-aspecto-4',
          parentId: 'p902',
          title: 'Aspecto 4 oficial futuro',
          kind: 'aspect',
        });
        return { ...t, nodes };
      });
    };
    const _origMatFuture2_ = siac43MatrixData_;
    siac43MatrixData_ = function() {
      const data = _origMatFuture2_();
      const ch01 = data.characteristics.find(c => c.code === 'CH-01');
      data.aspects = data.aspects.filter(a => a.code !== 'ASP-01' && a.code !== 'ASP-02' && a.code !== 'ASP-03');
      data.aspects.unshift({
        number: 99,
        code: 'ASP-99',
        factorNumber: 1,
        factorCode: 'F1',
        factorName: 'Identidad institucional',
        characteristicNumber: ch01.number,
        characteristicName: ch01.name,
        text: 'Aspecto histórico que luego aparece en catálogo oficial futuro',
        areaRoles: { DIR: 'L' },
        leadAreas: ['DIR'],
        supportAreas: [],
        recommendationIds: [],
        recommendationCount: 0,
      });
      return data;
    };
  `, hFuture2.ctx);
  const replayedFuture = hFuture2.rpcOk('siac43ModelGet', {}, admin.token);
  assert.equal(replayedFuture.revision, rMerge.revision);
  assert.deepEqual(replayedFuture.pendingReconciliation, { count: 0, items: [] });
});

test('7) [MEDIO #3] Blindar baseItemDigest en gateway: cliente no puede forjarlo y servidor fija el digest oficial real', () => {
  const h = createModel43Harness();
  const admin = h.bootstrapAdmin();
  const m0 = h.rpcOk('siac43ModelGet', {}, admin.token);

  for (const badPayload of [
    {
      operationId: uuid(7101),
      expectedModelRevision: m0.revision,
      targetLayer: 'macro',
      mutationAction: 'macroAspectUpdate',
      macrostructureId: 'alta-2025',
      nodeId: 'p871-aspecto-1',
      title: 'Intento forjar digest macro update',
      baseItemDigest: null,
    },
    {
      operationId: uuid(7102),
      expectedModelRevision: m0.revision,
      targetLayer: 'macro',
      mutationAction: 'macroAspectToggle',
      macrostructureId: 'alta-2025',
      nodeId: 'p871-aspecto-1',
      active: false,
      baseItemDigest: '',
    },
    {
      operationId: uuid(7103),
      expectedModelRevision: m0.revision,
      targetLayer: 'matrix',
      mutationAction: 'matrixAspectUpdate',
      aspectCode: 'ASP-01',
      text: 'Intento forjar digest matrix update',
      baseItemDigest: 'forged-digest',
    },
    {
      operationId: uuid(7104),
      expectedModelRevision: m0.revision,
      targetLayer: 'matrix',
      mutationAction: 'matrixAspectToggle',
      aspectCode: 'ASP-01',
      active: false,
      baseItemDigest: null,
    },
  ]) {
    const res = h.rpc('siac43ModelMutate', badPayload, admin.token);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'INVALID_INPUT');
  }

  // Mutación legítima sin baseItemDigest sí es aceptada y el servidor fija el digest oficial real
  const okUpdate = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(7105),
    expectedModelRevision: m0.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectUpdate',
    aspectCode: 'ASP-01',
    text: 'Cambio legítimo con digest calculado en servidor',
  }, admin.token);
  assert.equal(okUpdate.revision, m0.revision + 1);

  // Verificar que al cambiar el texto oficial en catálogo base sí se detecta divergencia (el digest oficial real quedó guardado)
  vm.runInContext(`
    const _origMat7_ = siac43MatrixData_;
    siac43MatrixData_ = function() {
      const data = _origMat7_();
      data.aspects.find(a => a.code === 'ASP-01').text = 'Cambio oficial posterior';
      return data;
    };
  `, h.ctx);
  const diverged = h.rpcOk('siac43ModelGet', {}, admin.token);
  assert.equal(diverged.pendingReconciliation.count, 1);
  assert.equal(diverged.pendingReconciliation.items[0].targetId, 'ASP-01');
  assert.match(diverged.pendingReconciliation.items[0].recordedBaseDigest, /^[0-9a-f]{64}$/);
});

test('8) [MEDIO #4] siac43ModelPropagateDrafts preserva posición relativa de secciones desactivadas y no agrega nuevos nodos inactivos', () => {
  const h = createModel43Harness();
  const admin = h.bootstrapAdmin();
  h.rpcOk('syncPrograms', {}, admin.token);
  const ingId = 'prog-fe7aa937d845b3bd0dead710';

  h.rpcOk('siac43UserInvite', {
    requestId: 'm8-coord', email: 'coord.m8@gmail.com', fullName: 'Coord M8',
    areaId: 'D ING', grants: [{ role: 'coordination', programId: ingId }],
  }, admin.token);
  const coordToken = h.loginDirect('coord.m8@gmail.com', 'sub-m8-coord').session;

  const rep = h.rpcOk('createReport', {
    programId: ingId,
    macrostructureId: 'alta-2025',
    title: 'Informe Posición Secciones M8',
    period: '2026-2',
    reportYear: 2026,
  }, coordToken);

  const before = h.rpcOk('getReport', { reportId: rep.id }, coordToken);
  const beforeIds = before.sections.map(s => s.id);
  const idx902Asp2Before = beforeIds.indexOf('p902-aspecto-2');
  const idxNextParentBefore = beforeIds.indexOf('p959');
  assert.ok(idx902Asp2Before > 0 && idxNextParentBefore > idx902Asp2Before);

  // Desactivar p902-aspecto-2 (ya presente en el borrador) y crear+desactivar un nodo nuevo (que NO debe agregarse al borrador)
  const m0 = h.rpcOk('siac43ModelGet', {}, admin.token);
  const togExisting = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(8101),
    expectedModelRevision: m0.revision,
    targetLayer: 'macro',
    mutationAction: 'macroAspectToggle',
    macrostructureId: 'alta-2025',
    nodeId: 'p902-aspecto-2',
    active: false,
  }, admin.token);
  const cNew = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(8102),
    expectedModelRevision: togExisting.revision,
    targetLayer: 'macro',
    mutationAction: 'macroAspectCreate',
    macrostructureId: 'alta-2025',
    parentId: 'p902',
    title: 'Aspecto nuevo luego desactivado antes de propagar',
  }, admin.token);
  const togNewOff = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(8103),
    expectedModelRevision: cNew.revision,
    targetLayer: 'macro',
    mutationAction: 'macroAspectToggle',
    macrostructureId: 'alta-2025',
    nodeId: cNew.nodeId,
    active: false,
  }, admin.token);

  h.rpcOk('siac43ModelPropagateDrafts', {
    operationId: uuid(8104),
    expectedModelRevision: togNewOff.revision,
    macrostructureId: 'alta-2025',
    reportIds: [rep.id],
  }, admin.token);

  const after = h.rpcOk('getReport', { reportId: rep.id }, coordToken);
  const afterIds = after.sections.map(s => s.id);
  const idx902Asp2After = afterIds.indexOf('p902-aspecto-2');
  const idxNextParentAfter = afterIds.indexOf('p959');
  assert.ok(idx902Asp2After > 0, 'p902-aspecto-2 existente debe conservarse en el borrador');
  assert.ok(idx902Asp2After < idxNextParentAfter,
    `p902-aspecto-2 debe permanecer antes de p959 y no ir al final (idx=${idx902Asp2After}, p959=${idxNextParentAfter})`);
  assert.ok(afterIds.indexOf('p902-aspecto-1') < idx902Asp2After && idx902Asp2After < afterIds.indexOf('p902-aspecto-3'),
    'p902-aspecto-2 debe conservar su orden relativo exacto entre p902-aspecto-1 y p902-aspecto-3');
  assert.equal(afterIds.includes(cNew.nodeId), false, 'Nodo nuevo inactivo no debe agregarse al borrador');
});

test('9) [BAJO #5] SIAC43_MATRIX_ACTION_FIELDS_ en Siac43Domain.gs coincide exactamente con Siac43Model.gs', () => {
  const h = createModel43Harness();
  const domainFields = plain(vm.runInContext(`
    Object.fromEntries([...SIAC43_MATRIX_ACTION_FIELDS_.entries()])
  `, h.ctx));
  const modelMutateFields = plain(vm.runInContext(`
    (() => {
      const set = new Set(['operationId', 'expectedModelRevision', 'targetLayer', 'mutationAction']);
      for (const spec of SIAC43_MODEL_MUTATION_FIELDS_.values()) {
        for (const f of spec.required) set.add(f);
        for (const f of spec.optional) set.add(f);
      }
      return [...set];
    })()
  `, h.ctx));

  assert.deepEqual(domainFields.siac43ModelGet, []);
  assert.deepEqual([...domainFields.siac43ModelMutate].sort(), [...modelMutateFields].sort());
  assert.deepEqual(
    [...domainFields.siac43ModelReconcile].sort(),
    ['decision', 'expectedModelRevision', 'macrostructureId', 'merged', 'operationId', 'targetId', 'targetLayer']
  );
  assert.deepEqual(
    [...domainFields.siac43ModelPropagateDrafts].sort(),
    ['expectedModelRevision', 'macrostructureId', 'operationId', 'reportIds']
  );
});

test('10) [MEDIO residual] Replay histórico de siac43AssignMatrix y siac43SyncMatrixToReport tolera desactivación o retiro futuro (MISSING) de aspectos usados', () => {
  const h = createModel43Harness();
  const admin = h.bootstrapAdmin();
  const adminToken = admin.token;
  h.rpcOk('syncPrograms', {}, adminToken);
  const ingProgramId = 'prog-fe7aa937d845b3bd0dead710';

  h.rpcOk('siac43UserInvite', {
    requestId: 'm10-coord', email: 'coord.m10@gmail.com', fullName: 'Coord M10',
    areaId: 'D ING', grants: [{ role: 'coordination', programId: ingProgramId }],
  }, adminToken);
  const coordToken = h.loginDirect('coord.m10@gmail.com', 'sub-m10-coord').session;

  const report = h.rpcOk('createReport', {
    programId: ingProgramId,
    macrostructureId: 'alta-2025',
    title: 'Informe Replay Histórico Matriz',
    period: '2026-2',
    reportYear: 2026,
  }, coordToken);

  const revInv = h.rpcOk('siac43UserInvite', {
    requestId: 'm10-rev', email: 'rev.m10@gmail.com', fullName: 'Rev M10',
    areaId: 'SAC', grants: [{ role: 'reviewer', programId: ingProgramId, reportId: report.id }],
  }, adminToken);
  const appInv = h.rpcOk('siac43UserInvite', {
    requestId: 'm10-app', email: 'app.m10@gmail.com', fullName: 'App M10',
    areaId: 'PLA', grants: [{ role: 'approver', programId: ingProgramId, reportId: report.id }],
  }, adminToken);
  const authInv = h.rpcOk('siac43UserInvite', {
    requestId: 'm10-auth', email: 'autor.m10@gmail.com', fullName: 'Autor M10',
    areaId: 'DIR', grants: [{ role: 'author', programId: ingProgramId, reportId: report.id, sectionId: 'p868' }],
  }, adminToken);
  assert.ok(appInv);
  h.loginDirect('rev.m10@gmail.com', 'sub-m10-rev');
  h.loginDirect('app.m10@gmail.com', 'sub-m10-app');
  const authToken = h.loginDirect('autor.m10@gmail.com', 'sub-m10-auth').session;

  const wf = h.rpcOk('workflowActivate', {
    reportId: report.id,
    reviewerId: revInv.principalId,
    operationId: uuid(10000),
  }, coordToken);

  // Asignar y sincronizar ASP-01 cuando está activo
  const assignRes = h.rpcOk('siac43AssignMatrix', {
    programId: ingProgramId,
    reportId: report.id,
    editionId: wf.editionId,
    expectedRevision: wf.revision,
    operationId: uuid(10001),
    assignments: [{
      sectionId: 'p868',
      leaderId: authInv.principalId,
      supportIds: [],
      priority: 'alta',
      dueDate: '2026-11-27',
      areaId: 'D ING',
      aspectIds: ['ASP-01'],
      matrixFactorId: 'F1',
      characteristicId: 'CH-01',
    }],
  }, adminToken);

  const syncRes = h.rpcOk('siac43SyncMatrixToReport', {
    programId: ingProgramId,
    reportId: report.id,
    editionId: wf.editionId,
    expectedRevision: assignRes.revision,
    operationId: uuid(10002),
    matrixFactorId: 'F1',
    targetSectionId: 'p868',
    aspectEntries: [{
      aspectId: 'ASP-01',
      content: 'Análisis histórico del PEP vinculado a ASP-01.',
      references: ['PEP UCC'],
    }],
    mode: 'append',
  }, adminToken);
  assert.deepEqual(syncRes.aspectIds, ['ASP-01']);

  // Desactivar ASP-01 posteriormente en el modelo -> replay y workspace deben seguir intactos
  const model0 = h.rpcOk('siac43ModelGet', {}, adminToken);
  h.rpcOk('siac43ModelMutate', {
    operationId: uuid(10003),
    expectedModelRevision: model0.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectToggle',
    aspectCode: 'ASP-01',
    active: false,
  }, adminToken);

  // Confirmar que replay en nueva VM tras desactivar ASP-01 NO falla por CONFLICT
  const hAfterToggle = h.reloadVm();
  const wsAfterToggle = hAfterToggle.rpcOk('siac43MyWorkspace', {}, authToken);
  assert.ok(wsAfterToggle.myTasks.some(t => t.sectionId === 'p868'));

  // Confirmar que nuevas asignaciones o syncs sobre ASP-01 desactivado se bloquean en gateway
  const assignInactive = hAfterToggle.rpc('siac43AssignMatrix', {
    programId: ingProgramId,
    reportId: report.id,
    editionId: wf.editionId,
    expectedRevision: syncRes.revision,
    operationId: uuid(10004),
    assignments: [{
      sectionId: 'p868',
      leaderId: authInv.principalId,
      supportIds: [],
      priority: 'media',
      dueDate: '2026-11-28',
      areaId: 'D ING',
      aspectIds: ['ASP-01'],
      matrixFactorId: 'F1',
      characteristicId: 'CH-01',
    }],
  }, adminToken);
  assert.equal(assignInactive.ok, false);
  assert.equal(assignInactive.error.code, 'CONFLICT');

  // Simular futura actualización del catálogo compilado donde ASP-01 fue retirado (MISSING)
  const h2 = h.reloadVm();
  vm.runInContext(`
    const __origMatrixFn_ = siac43MatrixData_;
    siac43MatrixData_ = function() {
      const m = __origMatrixFn_();
      return {
        ...m,
        aspects: m.aspects.filter(a => a.code !== 'ASP-01'),
      };
    };
  `, h2.ctx);

  // Replay de eventos históricos en siac43MyWorkspace no debe fallar y debe conservar trazabilidad
  const wsAfterMissing = h2.rpcOk('siac43MyWorkspace', {}, authToken);
  const p868Task = wsAfterMissing.myTasks.find(t => t.sectionId === 'p868' && t.reportId === report.id);
  assert.ok(p868Task, 'Debe conservar la tarea histórica de p868 tras retiro futuro de ASP-01');
  assert.deepEqual(p868Task.matrixAspectIds, ['ASP-01']);

  // En gateway tras retiro de ASP-01, no se puede volver a asignar/sincronizar ASP-01
  const syncAfterMissing = h2.rpc('siac43SyncMatrixToReport', {
    programId: ingProgramId,
    reportId: report.id,
    editionId: wf.editionId,
    expectedRevision: syncRes.revision,
    operationId: uuid(10005),
    matrixFactorId: 'F1',
    targetSectionId: 'p868',
    aspectEntries: [{
      aspectId: 'ASP-01',
      content: 'Intento nuevo tras retiro.',
      references: [],
    }],
    mode: 'append',
  }, adminToken);
  assert.equal(syncAfterMissing.ok, false);
});

test('11) Un borrador archivado conserva el uso de su aspecto personalizado sin aparecer en draftTargets', () => {
  const h = createModel43Harness();
  const { token: adminToken } = h.bootstrapAdmin();
  h.rpcOk('syncPrograms', {}, adminToken);
  const programId = 'prog-fe7aa937d845b3bd0dead710';
  const sectionId = 'p868';
  const coordEmail = 'coord.archivo.matriz@gmail.com';
  h.rpcOk('siac43UserInvite', {
    requestId: 'm11-coord', email: coordEmail, fullName: 'Coordinación sintética',
    areaId: 'D ING', grants: [{ role: 'coordination', programId }],
  }, adminToken);
  const coordToken = h.loginDirect(coordEmail, 'sub-m11-coord').session;
  const { id: reportId } = h.rpcOk('createReport', {
    programId, macrostructureId: 'alta-2025',
    title: 'Borrador sintético con aspecto personalizado', period: '2026-2', reportYear: 2026,
  }, coordToken);
  const reviewerEmail = 'rev.archivo.matriz@gmail.com';
  const { principalId: reviewerId } = h.rpcOk('siac43UserInvite', {
    requestId: 'm11-rev', email: reviewerEmail, fullName: 'Revisión sintética',
    areaId: 'SAC', grants: [{ role: 'reviewer', programId, reportId }],
  }, adminToken);
  h.loginDirect(reviewerEmail, 'sub-m11-rev');
  const approverEmail = 'aprob.archivo.matriz@gmail.com';
  h.rpcOk('siac43UserInvite', {
    requestId: 'm11-aprob', email: approverEmail, fullName: 'Aprobación sintética',
    areaId: 'PLA', grants: [{ role: 'approver', programId, reportId }],
  }, adminToken);
  h.loginDirect(approverEmail, 'sub-m11-aprob');
  const authorEmail = 'autor.archivo.matriz@gmail.com';
  const { principalId: authorId } = h.rpcOk('siac43UserInvite', {
    requestId: 'm11-autor', email: authorEmail, fullName: 'Autoría sintética',
    areaId: 'DIR', grants: [{ role: 'author', programId, reportId, sectionId }],
  }, adminToken);
  const authorToken = h.loginDirect(authorEmail, 'sub-m11-autor').session;
  const wf = h.rpcOk('workflowActivate', { reportId, reviewerId, operationId: uuid(11001) }, coordToken);

  const used = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(11002), expectedModelRevision: 0, targetLayer: 'matrix',
    mutationAction: 'matrixAspectCreate', characteristicCode: 'CH-01', text: 'Aspecto sintético asignado',
  }, adminToken);
  const unused = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(11003), expectedModelRevision: used.revision, targetLayer: 'matrix',
    mutationAction: 'matrixAspectCreate', characteristicCode: 'CH-01', text: 'Aspecto sintético sin vínculos',
  }, adminToken);
  h.rpcOk('siac43AssignMatrix', {
    reportId, editionId: wf.editionId, expectedRevision: wf.revision, operationId: uuid(11004),
    assignments: [{ sectionId, assignees: [authorId], dueDate: '2027-03-15', areaId: 'DIR', aspectIds: [used.aspectCode] }],
  }, coordToken);

  const readModel = harness => harness.rpcOk('siac43ModelGet', {}, adminToken);
  const isDraftTarget = model => model.draftTargets.some(target => target.reportId === reportId);
  const assertUsedAspect = model => {
    const aspect = model.matrix.aspects.find(item => item.code === used.aspectCode);
    assert.ok(aspect, 'El aspecto vinculado debe permanecer en la matriz');
    assert.equal(aspect.usageCount, 2, 'Una asignación vigente y una entrada en su historial');
    assert.equal(aspect.deletable, false);
    assert.equal(model.usageStats.matrixAspects[used.aspectCode], 2);
  };
  const draft = readModel(h);
  assert.equal(isDraftTarget(draft), true);
  assertUsedAspect(draft);

  assert.equal(h.rpcOk('siac43ReportArchive', {
    operationId: uuid(11005), reportId, action: 'archive',
  }, adminToken).archived, true);
  const archived = readModel(h);
  assert.equal(isDraftTarget(archived), false);

  const readJournal = () => h.ctx.siacGmailRuntime_().journalTransaction(events => plain(events));
  const beforeDelete = readJournal();
  const deletion = h.rpc('siac43ModelMutate', {
    operationId: uuid(11006), expectedModelRevision: archived.revision, targetLayer: 'matrix',
    mutationAction: 'matrixAspectDeleteCustom', aspectCode: used.aspectCode,
  }, adminToken);
  assert.equal(deletion.ok, false, 'Un uso en un informe archivado debe impedir la eliminación');
  assert.equal(deletion.error.code, 'CONFLICT');
  assert.deepEqual(readJournal(), beforeDelete, 'El rechazo no debe anexar eventos al journal');
  assertUsedAspect(archived);

  h.rpcOk('siac43ModelMutate', {
    operationId: uuid(11007), expectedModelRevision: unused.revision, targetLayer: 'matrix',
    mutationAction: 'matrixAspectDeleteCustom', aspectCode: unused.aspectCode,
  }, adminToken);

  const reloaded = h.reloadVm();
  const replayed = readModel(reloaded);
  assert.equal(isDraftTarget(replayed), false);
  assertUsedAspect(replayed);
  assert.equal(replayed.matrix.aspects.some(item => item.code === unused.aspectCode), false);

  assert.equal(reloaded.rpcOk('siac43ReportArchive', {
    operationId: uuid(11008), reportId, action: 'restore',
  }, adminToken).archived, false);
  const restored = readModel(reloaded);
  assert.equal(isDraftTarget(restored), true);
  assertUsedAspect(restored);
  const workspace = reloaded.rpcOk('siac43MyWorkspace', {}, authorToken);
  const task = workspace.myTasks.find(item => item.reportId === reportId && item.sectionId === sectionId);
  assert.deepEqual(task?.matrixAspectIds, [used.aspectCode]);
});

function createPropagationArchiveFixture() {
  const h = createModel43Harness();
  const { token } = h.bootstrapAdmin();
  h.rpcOk('syncPrograms', {}, token);
  const programId = 'prog-fe7aa937d845b3bd0dead710';
  const macrostructureId = 'alta-2025';
  const email = 'coord.propagacion.sintetica@gmail.com';
  h.rpcOk('siac43UserInvite', {
    requestId: 'm12-coord', email, fullName: 'Coordinación sintética',
    areaId: 'D ING', grants: [{ role: 'coordination', programId }],
  }, token);
  const coord = h.loginDirect(email, 'sub-m12-coord').session;
  const createDraft = title => h.rpcOk('createReport', {
    programId, macrostructureId, title, period: '2026-2', reportYear: 2026,
  }, coord).id;
  const activeId = createDraft('Borrador sintético operativo');
  const archiveId = createDraft('Borrador sintético para archivo');
  const nodeId = 'p871-aspecto-1';
  const title = 'Título sintético tras propagación';
  const changed = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(12001), expectedModelRevision: 0, targetLayer: 'macro',
    mutationAction: 'macroAspectUpdate', macrostructureId, nodeId, title,
  }, token);
  const archive = () => h.rpcOk('siac43ReportArchive', {
    operationId: uuid(12002), reportId: archiveId, action: 'archive',
  }, token);
  const command = { operationId: uuid(12003), expectedModelRevision: changed.revision, macrostructureId };
  const readJournal = (harness = h) => harness.ctx.siacGmailRuntime_().journalTransaction(events => plain(events));
  // Las secciones archivadas no se exponen vía RPC; se inspecciona el replay local del journal sintético.
  const readSections = (reportId, harness = h) => harness.ctx.siacGmailRuntime_().journalTransaction(events =>
    plain([...harness.ctx.siacReplay_(events).reports.get(reportId).sections.values()]));
  return { h, token, activeId, archiveId, nodeId, title, archive, command, readJournal, readSections };
}

test('12) B.0b: propagación implícita nueva sella y cambia solo el borrador operativo', () => {
  const f = createPropagationArchiveFixture();
  assert.equal(f.archive().archived, true);
  const archivedBefore = f.readSections(f.archiveId);
  const receipt = f.h.rpcOk('siac43ModelPropagateDrafts', f.command, f.token);
  assert.deepEqual(receipt.affectedReports.map(report => report.reportId), [f.activeId]);
  assert.deepEqual(f.readJournal().at(-1).data.command, { ...f.command, reportIds: [f.activeId] });
  assert.equal(f.readSections(f.activeId).find(section => section.id === f.nodeId).title, f.title);
  assert.deepEqual(f.readSections(f.archiveId), archivedBefore);

  const beforeRetry = f.readJournal();
  const retry = f.h.reloadVm().rpcOk('siac43ModelPropagateDrafts', f.command, f.token);
  assert.deepEqual(retry, { ...receipt, replayed: true });
  assert.deepEqual(f.readJournal(), beforeRetry);
});

test('13) B.0b: un lote explícito nuevo con un archivado se rechaza completo', () => {
  const f = createPropagationArchiveFixture();
  assert.equal(f.archive().archived, true);
  const before = f.readJournal();
  const activeBefore = f.readSections(f.activeId);
  const archivedBefore = f.readSections(f.archiveId);
  const result = f.h.rpc('siac43ModelPropagateDrafts', {
    ...f.command, reportIds: [f.activeId, f.archiveId],
  }, f.token);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INVALID_STATE');
  assert.deepEqual(f.readJournal(), before);
  assert.deepEqual(f.readSections(f.activeId), activeBefore);
  assert.deepEqual(f.readSections(f.archiveId), archivedBefore);
});

test('14) B.0b: el replay conserva el efecto anterior y el reintento exacto no reescribe tras archivar', () => {
  const f = createPropagationArchiveFixture();
  const command = { ...f.command, reportIds: [f.activeId, f.archiveId] };
  const receipt = f.h.rpcOk('siac43ModelPropagateDrafts', command, f.token);
  assert.equal(f.archive().archived, true);
  const reloaded = f.h.reloadVm();
  const before = f.readJournal(reloaded);
  const propagated = f.readSections(f.archiveId, reloaded);
  assert.equal(propagated.find(section => section.id === f.nodeId).title, f.title);
  assert.deepEqual(reloaded.rpcOk('siac43ModelPropagateDrafts', command, f.token), { ...receipt, replayed: true });

  const variants = [
    [{ ...command, expectedModelRevision: receipt.revision }, 'CONFLICT'],
    [{ ...command, reportIds: [f.archiveId, f.activeId] }, 'CONFLICT'],
    [{ ...command, reportIds: [f.activeId, f.activeId] }, 'INVALID_INPUT'],
    // El historial no dice si se omitieron los IDs; la selección actual no coincide con la sellada.
    [f.command, 'CONFLICT'],
  ];
  for (const [variant, code] of variants) {
    const rejected = reloaded.rpc('siac43ModelPropagateDrafts', variant, f.token);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, code);
  }
  assert.deepEqual(f.readJournal(reloaded), before);
  assert.deepEqual(f.readSections(f.archiveId, reloaded), propagated);
});

test('15) B.0b: replay histórico acepta destinos archivados ya sellados antes del nuevo gate', () => {
  const f = createPropagationArchiveFixture();
  assert.equal(f.archive().archived, true);
  const reportIds = [f.archiveId];
  const archivedEvent = f.readJournal().at(-1);
  // Simula un evento que el gateway anterior podía aceptar incluso estando ya archivado.
  f.h.ctx.siacGmailRuntime_().journalTransaction((_events, append) => append({
    v: 3, id: uuid(12004), at: archivedEvent.at, actor: archivedEvent.actor,
    action: 'siac43ModelPropagateDrafts', data: { command: { ...f.command, reportIds } },
  }));
  const reloaded = f.h.reloadVm();
  const before = f.readJournal(reloaded);
  assert.equal(f.readSections(f.archiveId, reloaded).find(section => section.id === f.nodeId).title, f.title);
  const reply = reloaded.rpcOk('siac43ModelPropagateDrafts', { ...f.command, reportIds }, f.token);
  assert.equal(reply.replayed, true);
  assert.deepEqual(reply.affectedReports.map(report => report.reportId), reportIds);
  assert.deepEqual(f.readJournal(reloaded), before);
});
