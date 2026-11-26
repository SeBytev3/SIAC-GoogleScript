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

const plain = value => JSON.parse(JSON.stringify(value));
const digest = input => createHash('sha256').update(input).digest('base64url');
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'siac43-prog-rep-kid', alg: 'RS256', use: 'sig' };
const jwks = { keys: [jwk] };
const jwtHeader = { alg: 'RS256', kid: jwk.kid, typ: 'JWT' };
const encodeB64Url = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
const makeIdToken = (claims, key = pair.privateKey) => {
  const input = `${encodeB64Url(jwtHeader)}.${encodeB64Url(claims)}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')}`;
};

function createProgramsReportsHarness(options = {}) {
  assert.ok(existsSync(STAGE43_SCRIPT), `Falta ${STAGE43_SCRIPT}`);
  assert.ok(existsSync(STAGE43_MODULE), `Falta ${STAGE43_MODULE}`);
  assert.ok(existsSync(DOMAIN43_FILE), `Falta ${DOMAIN43_FILE}`);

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

  function readJournalV4Events() {
    const sheet = state.sheets.find(s => s.properties.title === 'SIAC_EVENTS_V4');
    if (!sheet) return [];
    const rows = sheet.data[0].rowData || [];
    const events = [];
    for (const row of rows) {
      const cells = (row.values || []).slice(3).map(v => v?.userEnteredValue?.stringValue || '').filter(Boolean);
      if (!cells.length) continue;
      const parts = cells.map(c => JSON.parse(c));
      if (parts.length === 1 && parts[0].chunk === undefined) events.push(parts[0]);
      else events.push(JSON.parse(parts.map(p => p.chunk).join('')));
    }
    return events;
  }

  function reloadVm() {
    return createProgramsReportsHarness({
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
    readJournalV4Events,
    reloadVm,
  };
}

test('5) Compatibilidad GAS ES2020 y sufijos globales _ en Siac43Domain.gs', () => {
  const { buildPackage } = require(STAGE43_SCRIPT);
  const pkg = buildPackage();
  const scan = scanGasCompatibility(pkg);
  assert.equal(scan.issues.length, 0, `Issues GAS ES2020: ${JSON.stringify(scan.issues)}`);
  assertGasCompatibility(pkg);

  const code = readFileSync(DOMAIN43_FILE, 'utf8');
  const topLevelDecls = [...code.matchAll(/^(?:function|const|let|var)\s+([A-Za-z_$][\w$]*)/gm)].map(m => m[1]);
  assert.ok(topLevelDecls.length > 0);
  for (const name of topLevelDecls) {
    assert.ok(name.endsWith('_'), `Declaración global sin sufijo _ en Siac43Domain.gs: ${name}`);
  }
});

test('1) owner_admin y admin sin grant coordination por programa ven macroestructuras, crean informes alta-2025 (con aspectos del modelo) y activan flujo; no-admin aislado recibe NOT_FOUND', () => {
  const h = createProgramsReportsHarness();
  h.bootstrapAdmin('planeacion.inicial@gmail.com', 'sub-admin-inicial');
  h.props.set('SIAC_GMAIL_FOUNDER_EMAIL', 'owner.planeacion@gmail.com');
  h.ctx.siac43MigrateFounderFromEditor_({
    requestId: 'mig-owner-global', email: 'owner.planeacion@gmail.com', fullName: 'Propietario de Planeación',
  });
  const ownerAdmin = { token: h.loginDirect('owner.planeacion@gmail.com', 'sub-owner').session };

  // Delegated admin (only role: 'admin', NO coordination grant)
  h.rpcOk('siac43UserInvite', {
    requestId: 'inv-delegated-admin',
    email: 'admin.delegado@gmail.com',
    fullName: 'Admin Delegado',
    areaId: 'PLA',
    grants: [{ role: 'admin' }],
  }, ownerAdmin.token);
  const adminSession = h.loginDirect('admin.delegado@gmail.com', 'sub-admin-del');

  // Incluso antes de syncPrograms, list devuelve las 3 macroestructuras a owner_admin y admin
  const listBeforeSync = h.rpcOk('list', {}, ownerAdmin.token);
  assert.deepEqual(
    listBeforeSync.macrostructures.map(m => m.id).sort(),
    ['alta-2025', 'condiciones-2025', 'situacional-2025']
  );

  // syncPrograms
  h.rpcOk('syncPrograms', {}, ownerAdmin.token);

  for (const tok of [ownerAdmin.token, adminSession.session]) {
    const listed = h.rpcOk('list', {}, tok);
    assert.equal(listed.programs.length, 22);
    assert.ok(listed.programs.every(p => p.canCreateReport === true), 'admin/owner_admin debe tener canCreateReport: true en todos los programas');
    assert.deepEqual(
      listed.macrostructures.map(m => m.id).sort(),
      ['alta-2025', 'condiciones-2025', 'situacional-2025']
    );
  }

  // Personalizar el modelo (editar aspecto existente y crear aspecto nuevo en alta-2025)
  const modelBefore = h.rpcOk('siac43ModelGet', {}, ownerAdmin.token);
  const altaModel = modelBefore.macrostructures.find(m => m.id === 'alta-2025');
  const firstFactor = altaModel.nodes.find(n => n.kind === 'factor');
  const firstChar = altaModel.nodes.find(n => n.kind === 'characteristic' && n.parentId === firstFactor.id);
  const firstAsp = altaModel.nodes.find(n => n.kind === 'aspect' && n.parentId === firstChar.id);

  const mut1 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(101),
    expectedModelRevision: modelBefore.revision,
    targetLayer: 'macro',
    mutationAction: 'macroAspectUpdate',
    macrostructureId: 'alta-2025',
    nodeId: firstAsp.id,
    title: `${firstAsp.title} [Editado Admin]`,
  }, ownerAdmin.token);

  const mut2 = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(102),
    expectedModelRevision: mut1.revision,
    targetLayer: 'macro',
    mutationAction: 'macroAspectCreate',
    macrostructureId: 'alta-2025',
    parentId: firstChar.id,
    title: 'Aspecto adicional de alta calidad',
    guidance: 'Orientación de prueba',
  }, adminSession.session);
  assert.ok(mut2.nodeId);

  // owner_admin sin grant coordination crea informe alta-2025 sobre Ingeniería de Sistemas
  const ingId = 'prog-fe7aa937d845b3bd0dead710';
  const repOwner = h.rpcOk('createReport', {
    programId: ingId,
    macrostructureId: 'alta-2025',
    title: 'Informe Alta Calidad Sistemas 2026',
    period: '2026-2',
    reportYear: 2026,
    requestId: uuid(103),
  }, ownerAdmin.token);
  assert.ok(repOwner.id);

  // admin delegado también puede abrir y crear informe en otro programa (Psicología)
  const psiId = 'prog-c2b78c90f214c5ec2b2cac23';
  const repAdmin = h.rpcOk('createReport', {
    programId: psiId,
    macrostructureId: 'alta-2025',
    title: 'Informe Alta Calidad Psicología 2026',
    period: '2026-2',
    reportYear: 2026,
    requestId: uuid(104),
  }, adminSession.session);
  assert.ok(repAdmin.id);

  // Abrir informe con owner_admin y admin (workflowGet + getReport) e inspeccionar factores/características/aspectos
  const viewRep = h.rpcOk('getReport', { reportId: repOwner.id }, ownerAdmin.token);
  assert.ok(viewRep.sections.some(s => s.kind === 'factor'));
  assert.ok(viewRep.sections.some(s => s.kind === 'characteristic'));
  assert.ok(viewRep.sections.some(s => s.id === firstAsp.id && s.title.includes('[Editado Admin]')));
  assert.ok(viewRep.sections.some(s => s.id === mut2.nodeId && s.title === 'Aspecto adicional de alta calidad'));

  const wfBeforeAct = h.rpcOk('workflowGet', { reportId: repOwner.id }, adminSession.session);
  assert.equal(wfBeforeAct.active, false);
  assert.equal(wfBeforeAct.full, true);

  // Invitar revisor y aprobador para repOwner, luego admin/owner_admin activa el flujo sin tener grant coordination
  const rev = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-rev-1',
    email: 'revisor.alta@gmail.com',
    fullName: 'Revisor Alta',
    areaId: 'SAC',
    grants: [{ role: 'reviewer', programId: ingId, reportId: repOwner.id }],
  }, ownerAdmin.token);
  h.rpcOk('siac43UserInvite', {
    requestId: 'inv-app-1',
    email: 'aprobador.alta@gmail.com',
    fullName: 'Aprobador Alta',
    areaId: 'PLA',
    grants: [{ role: 'approver', programId: ingId, reportId: repOwner.id }],
  }, ownerAdmin.token);
  h.loginDirect('revisor.alta@gmail.com', 'sub-rev-alta');
  h.loginDirect('aprobador.alta@gmail.com', 'sub-app-alta');

  const wfReady = h.rpcOk('workflowGet', { reportId: repOwner.id }, ownerAdmin.token);
  assert.equal(wfReady.canActivate, true);
  assert.ok(wfReady.reviewerCandidates.some(c => c.id === rev.principalId));

  const activated = h.rpcOk('workflowActivate', {
    reportId: repOwner.id,
    reviewerId: rev.principalId,
    operationId: uuid(105),
  }, adminSession.session);
  assert.equal(activated.state, 'Borrador');
  const ownerWorkspace = h.rpcOk('siac43MyWorkspace', { includeBundle: true }, ownerAdmin.token);
  assert.equal(ownerWorkspace.profile.isOwnerAdmin, true);
  assert.ok(ownerWorkspace.bundle.planningReports.reports.some(r => r.id === repAdmin.id));
  assert.equal(ownerWorkspace.bundle.model.macrostructures.length, 3);
  assert.equal(ownerWorkspace.summary.programs.find(r => r.reportId === repOwner.id).canManageAssignments, true);
  assert.equal(ownerWorkspace.summary.programs.find(r => r.reportId === repOwner.id).canAssign, true);
  assert.equal(ownerWorkspace.summary.programs.find(r => r.reportId === repAdmin.id).canAssign, false);

  const noSelfApproval = h.rpc('workflowTransition', {
    reportId: repOwner.id, editionId: activated.editionId, expectedRevision: activated.revision,
    operationId: uuid(108), transition: 'approve',
  }, ownerAdmin.token);
  assert.equal(noSelfApproval.error.code, 'NOT_FOUND');
  // Autor asignado solo a un factor de repOwner (Ingeniería de Sistemas) está estrictamente aislado respecto a Psicología
  const authIsoInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-author-iso',
    email: 'autor.sistemas@gmail.com',
    fullName: 'Autor Sistemas',
    areaId: 'DIR',
    grants: [{ role: 'author', programId: ingId, reportId: repOwner.id, sectionId: firstFactor.id }],
  }, ownerAdmin.token);
  const authorSession = h.loginDirect('autor.sistemas@gmail.com', 'sub-author-sis');
  const assigned = h.rpcOk('siac43AssignMatrix', {
    reportId: repOwner.id,
    editionId: activated.editionId,
    expectedRevision: activated.revision,
    operationId: uuid(106),
    assignments: [{
      sectionId: firstFactor.id,
      assignees: [authIsoInv.principalId],
      dueDate: '2026-12-15',
      areaId: 'DIR',
      aspectIds: [],
    }],
  }, ownerAdmin.token);
  const authorCreatePsi = h.rpc('createReport', {
    programId: psiId,
    macrostructureId: 'alta-2025',
    title: 'No autorizado',
    period: '2026-2',
    reportYear: 2026,
    requestId: uuid(107),
  }, authorSession.session);
  assert.equal(authorCreatePsi.ok, false);
  assert.equal(authorCreatePsi.error.code, 'NOT_FOUND');

  const authorGetPsi = h.rpc('getReport', { reportId: repAdmin.id }, authorSession.session);
  assert.equal(authorGetPsi.ok, false);
  assert.equal(authorGetPsi.error.code, 'NOT_FOUND');

  const authorWfPsi = h.rpc('workflowGet', { reportId: repAdmin.id }, authorSession.session);
  assert.equal(authorWfPsi.ok, false);
  assert.equal(authorWfPsi.error.code, 'NOT_FOUND');

  const authorList = h.rpcOk('list', {}, authorSession.session);
  assert.deepEqual(authorList.reports.map(r => r.id), [repOwner.id]);
  assert.deepEqual(authorList.programs.map(p => p.id), [ingId]);
  assert.equal(authorList.programs[0].canCreateReport, false);
  assert.deepEqual(authorList.macrostructures, []);

  const submitted = h.rpcOk('workflowTransition', {
    reportId: repOwner.id, editionId: activated.editionId, expectedRevision: assigned.revision,
    operationId: uuid(109), transition: 'submit',
  }, ownerAdmin.token);
  assert.equal(submitted.state, 'Enviado');
  assert.equal(h.rpc('workflowTransition', {
    reportId: repOwner.id, editionId: submitted.editionId, expectedRevision: submitted.revision,
    operationId: uuid(110), transition: 'validate',
  }, ownerAdmin.token).error.code, 'NOT_FOUND', 'El rol global no sustituye al revisor designado');
});

test('2) Doble autorización de programas (siac43ProgramRequestCreate/Decide) con Nivel, Facultad, SNIES opcional, persistencia v:3, reloadVm(), visibilidad e idempotencia', () => {
  const h = createProgramsReportsHarness();
  const admin = h.bootstrapAdmin();
  h.rpcOk('syncPrograms', {}, admin.token);

  const admin2Inv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-adm2-p2',
    email: 'admin2.p2@gmail.com',
    fullName: 'Admin Dos P2',
    areaId: 'PLA',
    grants: [{ role: 'admin' }],
  }, admin.token);
  const admin2Token = h.loginDirect('admin2.p2@gmail.com', 'sub-adm2-p2').session;
  h.rpcOk('siac43ProgramApproversSet', {
    operationId: uuid(199),
    principalIds: [admin.adminId, admin2Inv.principalId],
  }, admin.token);

  const ingId = 'prog-fe7aa937d845b3bd0dead710';
  h.rpcOk('siac43UserInvite', {
    requestId: 'inv-coord-p2',
    email: 'coord.p2@gmail.com',
    fullName: 'Coord P2',
    areaId: 'D ING',
    grants: [{ role: 'coordination', programId: ingId }],
  }, admin.token);
  const coordToken = h.loginDirect('coord.p2@gmail.com', 'sub-coord-p2').session;

  // No-admin rechazado con NOT_FOUND
  const nonAdminRes = h.rpc('siac43CreateProgram', {
    operationId: uuid(200),
    name: 'Maestría en Analítica de Datos',
    levelId: 'posgrado',
    facultyId: 'fac-ing',
  }, coordToken);
  assert.equal(nonAdminRes.ok, false);
  assert.equal(nonAdminRes.error.code, 'NOT_FOUND');

  // Creación unilateral por admin bloqueada con FORBIDDEN
  const unilateralRes = h.rpc('siac43CreateProgram', {
    operationId: uuid(200),
    name: 'Maestría en Analítica de Datos',
    levelId: 'posgrado',
    facultyId: 'fac-ing',
  }, admin.token);
  assert.equal(unilateralRes.ok, false);
  assert.equal(unilateralRes.error.code, 'FORBIDDEN');

  // Faltante o inválido levelId / facultyId / snies -> INVALID_INPUT en siac43ProgramRequestCreate
  for (const badPayload of [
    { operationId: uuid(201), kind: 'create', name: 'Programa X', facultyId: 'fac-ing' },
    { operationId: uuid(202), kind: 'create', name: 'Programa X', levelId: 'doctorado', facultyId: 'fac-ing' },
    { operationId: uuid(203), kind: 'create', name: 'Programa X', levelId: 'posgrado' },
    { operationId: uuid(204), kind: 'create', name: 'Programa X', levelId: 'posgrado', facultyId: 'fac-inexistente' },
    { operationId: uuid(205), kind: 'create', name: 'Programa X', levelId: 'posgrado', facultyId: 'fac-ing', snies: 'ABC-12' },
    { operationId: uuid(206), kind: 'create', name: 'Programa X', levelId: 'posgrado', facultyId: 'fac-ing', snies: '12' },
  ]) {
    const res = h.rpc('siac43ProgramRequestCreate', badPayload, admin.token);
    assert.equal(res.ok, false, `Debió fallar con payload ${JSON.stringify(badPayload)}`);
    assert.equal(res.error.code, 'INVALID_INPUT');
  }

  // Creación válida completa con doble autorización
  const opCreate = uuid(210);
  const reqCreated = h.rpcOk('siac43ProgramRequestCreate', {
    operationId: opCreate,
    kind: 'create',
    name: 'Maestría en Analítica de Datos',
    levelId: 'posgrado',
    facultyId: 'fac-ing',
    snies: '109988',
    code: 'MAD-01',
    campus: 'Bogotá',
  }, admin.token);
  assert.equal(reqCreated.status, 'pendiente_autorizacion');
  assert.equal(reqCreated.replayed, false);

  // Idempotencia: mismo operationId + mismo payload -> replayed: true
  const replayed = h.rpcOk('siac43ProgramRequestCreate', {
    operationId: opCreate,
    kind: 'create',
    name: 'Maestría en Analítica de Datos',
    levelId: 'posgrado',
    facultyId: 'fac-ing',
    snies: '109988',
    code: 'MAD-01',
    campus: 'Bogotá',
  }, admin.token);
  assert.equal(replayed.requestId, reqCreated.requestId);
  assert.equal(replayed.replayed, true);

  // Idempotencia: mismo operationId + distinto payload -> CONFLICT
  const diffPayload = h.rpc('siac43ProgramRequestCreate', {
    operationId: opCreate,
    kind: 'create',
    name: 'Maestría en Ciencia de Datos',
    levelId: 'posgrado',
    facultyId: 'fac-ing',
    snies: '109989',
  }, admin.token);
  assert.equal(diffPayload.ok, false);
  assert.equal(diffPayload.error.code, 'CONFLICT');

  const decApproved = h.rpcOk('siac43ProgramRequestDecide', {
    operationId: uuid(219),
    requestId: reqCreated.requestId,
    decision: 'aprobada',
  }, admin2Token);
  const createdId = decApproved.resultingProgramId;
  assert.ok(createdId);

  // Persiste como eventos v:3 en SIAC_EVENTS_V4
  const v4Events = h.readJournalV4Events();
  const progEvent = v4Events.find(ev => ev.action === 'siac43ProgramRequestCreate');
  assert.ok(progEvent, 'Debe persistir evento siac43ProgramRequestCreate en SIAC_EVENTS_V4');
  assert.equal(progEvent.v, 3);
  assert.equal(progEvent.data.command.operationId, opCreate);

  // SNIES duplicado rechazado con CONFLICT
  const dupSnies = h.rpc('siac43ProgramRequestCreate', {
    operationId: uuid(211),
    kind: 'create',
    name: 'Maestría en Estadística Aplicada',
    levelId: 'posgrado',
    facultyId: 'fac-ing',
    snies: '109988',
  }, admin.token);
  assert.equal(dupSnies.ok, false);
  assert.equal(dupSnies.error.code, 'CONFLICT');

  // Sobrevive reloadVm() (siacReplay_)
  const h2 = h.reloadVm();
  const admin2 = h2.loginDirect(admin.email, 'sub-admin-1');

  const ws = h2.rpcOk('siac43MyWorkspace', {}, admin2.session);
  const inCat = ws.catalog.programs.find(p => p.id === createdId);
  assert.ok(inCat, 'Debe aparecer en catalog.programs tras reloadVm');
  assert.equal(inCat.levelId, 'posgrado');
  assert.equal(inCat.facultyId, 'fac-ing');
  assert.equal(inCat.snies, '109988');
  assert.equal(inCat.origin, 'custom');

  const inInst = ws.institutionalPrograms.find(p => p.id === createdId);
  assert.ok(inInst, 'Debe aparecer en institutionalPrograms tras reloadVm');
  assert.equal(inInst.levelName, 'Posgrado');
  assert.equal(inInst.facultyName, 'Ingeniería');
  assert.equal(inInst.code, 'MAD-01');
  assert.equal(inInst.campus, 'Bogotá');
  assert.equal(inInst.snies, '109988');
  assert.equal(inInst.inJournal, true);
  assert.equal(inInst.canCreateReport, true);

  const listAfter = h2.rpcOk('list', {}, admin2.session);
  assert.ok(listAfter.programs.some(p => p.id === createdId && p.canCreateReport === true));

  const planningAfter = h2.rpcOk('siac42PlanningReports', {}, admin2.session);
  assert.ok(planningAfter.programs.some(p => p.id === createdId && p.name === 'Maestría en Analítica de Datos'));

  // Permite crear informe alta-2025 inmediatamente sobre él
  const newRep = h2.rpcOk('createReport', {
    programId: createdId,
    macrostructureId: 'alta-2025',
    title: 'Autoevaluación Analítica 2026',
    period: '2026-2',
    reportYear: 2026,
    requestId: uuid(212),
  }, admin2.session);
  assert.equal(newRep.programId, createdId);

  const wsAfterRep = h2.rpcOk('siac43MyWorkspace', {}, admin2.session);
  const sumProg = wsAfterRep.summary.programs.find(p => p.reportId === newRep.id);
  assert.ok(sumProg);
  assert.equal(sumProg.levelId, 'posgrado');
  assert.equal(sumProg.facultyId, 'fac-ing');
  assert.equal(sumProg.facultyName, 'Ingeniería');
});

test('3) Detección inteligente de duplicados exactos, similitud tipográfica (Damerau-Levenshtein) y siac43CheckProgramName', () => {
  const h = createProgramsReportsHarness();
  const admin = h.bootstrapAdmin();
  h.rpcOk('syncPrograms', {}, admin.token);
  const admin2Inv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-adm2-p3',
    email: 'admin2.p3@gmail.com',
    fullName: 'Admin Dos P3',
    areaId: 'PLA',
    grants: [{ role: 'admin' }],
  }, admin.token);
  const admin2Token = h.loginDirect('admin2.p3@gmail.com', 'sub-adm2-p3').session;
  h.rpcOk('siac43ProgramApproversSet', {
    operationId: uuid(299),
    principalIds: [admin.adminId, admin2Inv.principalId],
  }, admin.token);

  // No-admin rechazado en siac43CheckProgramName
  const ingId = 'prog-fe7aa937d845b3bd0dead710';
  h.rpcOk('siac43UserInvite', {
    requestId: 'inv-coord-p3',
    email: 'coord.p3@gmail.com',
    fullName: 'Coord P3',
    areaId: 'D ING',
    grants: [{ role: 'coordination', programId: ingId }],
  }, admin.token);
  const coordToken = h.loginDirect('coord.p3@gmail.com', 'sub-coord-p3').session;
  const checkDenied = h.rpc('siac43CheckProgramName', { name: 'Ingenieria de Sistemas' }, coordToken);
  assert.equal(checkDenied.ok, false);
  assert.equal(checkDenied.error.code, 'NOT_FOUND');

  // Duplicados exactos normalizados: bloqueados definitivamente incluso con confirmSimilar: true + justification
  let opSeq = 300;
  for (const exactName of ['Ingenieria de Sistemas', 'INGENIERÍA  DE  SISTEMAS', 'Ingeniería de Sistemás']) {
    const checked = h.rpcOk('siac43CheckProgramName', { name: exactName }, admin.token);
    assert.ok(checked.exactMatch, `Debe detectar exactMatch para "${exactName}"`);
    assert.equal(checked.exactMatch.name, 'Ingeniería de Sistemas');
    assert.equal(checked.canCreate, false);

    const createBlocked = h.rpc('siac43ProgramRequestCreate', {
      operationId: uuid(++opSeq),
      kind: 'create',
      name: exactName,
      levelId: 'pregrado',
      facultyId: 'fac-ing',
      confirmSimilar: true,
      justification: 'Justificación extensa intentando crear duplicado exacto',
    }, admin.token);
    assert.equal(createBlocked.ok, false, `Debe bloquear duplicado exacto "${exactName}" incluso con confirmSimilar`);
    assert.equal(createBlocked.error.code, 'CONFLICT');
  }

  // Errores tipográficos -> similarMatches sin exactMatch
  for (const typoName of [
    'Ingeniería de Sistemass',
    'Ingenieria de Sistema',
    'Ingenería de Sistemas',
    'Ingeniería en Sistemas',
  ]) {
    const checked = h.rpcOk('siac43CheckProgramName', { name: typoName }, admin.token);
    assert.equal(checked.exactMatch, null, `No debe ser exactMatch para "${typoName}"`);
    assert.ok(Array.isArray(checked.similarMatches) && checked.similarMatches.length >= 1,
      `Debe detectar similarMatches para "${typoName}"`);
    const match = checked.similarMatches[0];
    assert.equal(match.name, 'Ingeniería de Sistemas');
    assert.equal(match.levelId, 'pregrado');
    assert.equal(match.levelName, 'Pregrado');
    assert.equal(match.facultyId, 'fac-ing');
    assert.equal(match.facultyName, 'Ingeniería');
  }

  // Sin falsos positivos
  for (const distinctName of ['Maestría en Analítica de Datos', 'Ingeniería Química Aplicada']) {
    const checked = h.rpcOk('siac43CheckProgramName', { name: distinctName }, admin.token);
    assert.equal(checked.exactMatch, null);
    assert.deepEqual(checked.similarMatches, [], `No debe marcar falso positivo para "${distinctName}"`);
    assert.equal(checked.canCreate, true);
  }

  // Crear con nombre similar sin confirmSimilar -> CONFLICT sugiriendo existente
  const simNoConfirm = h.rpc('siac43ProgramRequestCreate', {
    operationId: uuid(320),
    kind: 'create',
    name: 'Ingeniería en Sistemas',
    levelId: 'pregrado',
    facultyId: 'fac-ing',
  }, admin.token);
  assert.equal(simNoConfirm.ok, false);
  assert.equal(simNoConfirm.error.code, 'CONFLICT');
  assert.match(simNoConfirm.error.message, /Ingeniería de Sistemas/);

  // confirmSimilar: true pero justification < 10 chars -> INVALID_INPUT
  const simShortJust = h.rpc('siac43ProgramRequestCreate', {
    operationId: uuid(321),
    kind: 'create',
    name: 'Ingeniería en Sistemas',
    levelId: 'pregrado',
    facultyId: 'fac-ing',
    confirmSimilar: true,
    justification: 'Muy corta',
  }, admin.token);
  assert.equal(simShortJust.ok, false);
  assert.equal(simShortJust.error.code, 'INVALID_INPUT');

  // confirmSimilar: true y justification >= 10 chars -> solicitud pendiente y luego aprobada por 2.º aprobador
  const justText = 'Programa distinto aprobado por registro calificado vigente en modalidad virtual';
  const simReq = h.rpcOk('siac43ProgramRequestCreate', {
    operationId: uuid(322),
    kind: 'create',
    name: 'Ingeniería en Sistemas',
    levelId: 'pregrado',
    facultyId: 'fac-ing',
    confirmSimilar: true,
    justification: justText,
  }, admin.token);
  const simDec = h.rpcOk('siac43ProgramRequestDecide', {
    operationId: uuid(323),
    requestId: simReq.requestId,
    decision: 'aprobada',
  }, admin2Token);
  assert.ok(simDec.resultingProgramId);

  const v4Events = h.readJournalV4Events();
  const simEvent = v4Events.find(ev => ev.action === 'siac43ProgramRequestCreate' && ev.data.command.operationId === uuid(322));
  assert.ok(simEvent);
  assert.equal(simEvent.data.command.payload.confirmSimilar, true);
  assert.equal(simEvent.data.command.payload.justification, justText);
});

test('4) Visibilidad por rol en Mi espacio -> Programas (institutionalPrograms): admin ve 22 + creados; author aislado solo ve su ámbito', () => {
  const h = createProgramsReportsHarness();
  const admin = h.bootstrapAdmin();
  h.rpcOk('syncPrograms', {}, admin.token);
  const admin2Inv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-adm2-p4',
    email: 'admin2.p4@gmail.com',
    fullName: 'Admin Dos P4',
    areaId: 'PLA',
    grants: [{ role: 'admin' }],
  }, admin.token);
  const admin2Token = h.loginDirect('admin2.p4@gmail.com', 'sub-adm2-p4').session;
  h.rpcOk('siac43ProgramApproversSet', {
    operationId: uuid(400),
    principalIds: [admin.adminId, admin2Inv.principalId],
  }, admin.token);

  const customReq = h.rpcOk('siac43ProgramRequestCreate', {
    operationId: uuid(401),
    kind: 'create',
    name: 'Maestría en Inteligencia Artificial',
    levelId: 'posgrado',
    facultyId: 'fac-ing',
    snies: '110220',
  }, admin.token);
  const customDec = h.rpcOk('siac43ProgramRequestDecide', {
    operationId: uuid(409),
    requestId: customReq.requestId,
    decision: 'aprobada',
  }, admin2Token);
  const customProg = { id: customDec.resultingProgramId };

  const ingId = 'prog-fe7aa937d845b3bd0dead710';
  const derId = 'prog-bf11f5652fbf62ba920488ea';

  const repIng = h.rpcOk('createReport', {
    programId: ingId,
    macrostructureId: 'alta-2025',
    title: 'Informe Sistemas 2026',
    period: '2026-2',
    reportYear: 2026,
    requestId: uuid(402),
  }, admin.token);
  const repDer = h.rpcOk('createReport', {
    programId: derId,
    macrostructureId: 'alta-2025',
    title: 'Informe Derecho 2026',
    period: '2026-2',
    reportYear: 2026,
    requestId: uuid(403),
  }, admin.token);

  // Admin ve 22 oficiales + 1 creado = 23 programas con metadata completa y reportCount correcto
  const wsAdmin = h.rpcOk('siac43MyWorkspace', {}, admin.token);
  assert.equal(wsAdmin.institutionalPrograms.length, 23);
  const adminIng = wsAdmin.institutionalPrograms.find(p => p.id === ingId);
  const adminCustom = wsAdmin.institutionalPrograms.find(p => p.id === customProg.id);
  assert.ok(adminIng);
  assert.equal(adminIng.levelId, 'pregrado');
  assert.equal(adminIng.levelName, 'Pregrado');
  assert.equal(adminIng.facultyId, 'fac-ing');
  assert.equal(adminIng.facultyName, 'Ingeniería');
  assert.equal(adminIng.origin, 'official');
  assert.equal(adminIng.reportCount, 1);
  assert.equal(adminIng.canCreateReport, true);
  assert.ok(adminCustom);
  assert.equal(adminCustom.origin, 'custom');
  assert.equal(adminCustom.reportCount, 0);
  assert.equal(adminCustom.canCreateReport, true);

  // Author asignado SOLO a un informe de Ingeniería de Sistemas
  const rev = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-rev-4',
    email: 'rev4@gmail.com',
    fullName: 'Rev 4',
    areaId: 'SAC',
    grants: [{ role: 'reviewer', programId: ingId, reportId: repIng.id }],
  }, admin.token);
  h.rpcOk('siac43UserInvite', {
    requestId: 'inv-app-4',
    email: 'app4@gmail.com',
    fullName: 'App 4',
    areaId: 'PLA',
    grants: [{ role: 'approver', programId: ingId, reportId: repIng.id }],
  }, admin.token);
  const auth4Inv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-auth-4',
    email: 'autor4@gmail.com',
    fullName: 'Autor 4',
    areaId: 'DIR',
    grants: [{ role: 'author', programId: ingId, reportId: repIng.id, sectionId: 'p868' }],
  }, admin.token);
  h.loginDirect('rev4@gmail.com', 'sub-rev-4');
  h.loginDirect('app4@gmail.com', 'sub-app-4');
  const authSession = h.loginDirect('autor4@gmail.com', 'sub-auth-4');
  const actIng = h.rpcOk('workflowActivate', {
    reportId: repIng.id,
    reviewerId: rev.principalId,
    operationId: uuid(404),
  }, admin.token);
  h.rpcOk('siac43AssignMatrix', {
    reportId: repIng.id,
    editionId: actIng.editionId,
    expectedRevision: actIng.revision,
    operationId: uuid(405),
    assignments: [{
      sectionId: 'p868',
      assignees: [auth4Inv.principalId],
      dueDate: '2026-12-15',
      areaId: 'DIR',
      aspectIds: [],
    }],
  }, admin.token);

  const wsAuthor = h.rpcOk('siac43MyWorkspace', {}, authSession.session);
  assert.deepEqual(wsAuthor.institutionalPrograms.map(p => p.id), [ingId]);
  assert.equal(wsAuthor.institutionalPrograms[0].name, 'Ingeniería de Sistemas');
  assert.equal(wsAuthor.institutionalPrograms[0].reportCount, 1);
  assert.equal(wsAuthor.institutionalPrograms[0].canCreateReport, false);
  assert.equal(wsAuthor.summary.programs.every(p => p.reportId !== repDer.id), true);

  // ALTO #1: author aislado NO recibe programas ajenos ni custom en catalog.programs ni catalog.macrostructures
  assert.deepEqual(wsAuthor.catalog.programs.map(p => p.id), [ingId]);
  assert.equal(wsAuthor.catalog.programs.some(p => p.id === customProg.id || p.id === derId), false);
  assert.equal(Object.hasOwn(wsAuthor.catalog.programs[0], 'snies'), false);
  assert.equal(Object.hasOwn(wsAuthor.catalog.programs[0], 'code'), false);
  assert.equal(Object.hasOwn(wsAuthor.catalog.programs[0], 'campus'), false);
  assert.equal(Object.hasOwn(wsAuthor.catalog.programs[0], 'createdBy'), false);
  assert.deepEqual(wsAuthor.catalog.macrostructures, []);

  // Coordinador de customProg sí recibe su programa (con snies) y macrostructures, pero NO programas ajenos
  h.rpcOk('siac43UserInvite', {
    requestId: 'inv-coord-custom-4',
    email: 'coord.custom4@gmail.com',
    fullName: 'Coord Custom 4',
    areaId: 'D ING',
    grants: [{ role: 'coordination', programId: customProg.id }],
  }, admin.token);
  const coordCustomTok = h.loginDirect('coord.custom4@gmail.com', 'sub-coord-c4').session;
  const wsCoordCustom = h.rpcOk('siac43MyWorkspace', {}, coordCustomTok);
  assert.deepEqual(wsCoordCustom.catalog.programs.map(p => p.id), [customProg.id]);
  assert.equal(wsCoordCustom.catalog.programs[0].snies, '110220');
  assert.equal(Object.hasOwn(wsCoordCustom.catalog.programs[0], 'createdBy'), false);
  assert.ok(wsCoordCustom.catalog.macrostructures.length >= 2);
});

test('5) MEDIO #2: normalizedKey se calcula sobre texto sanitizado por siacGmailText_ (identificador con mayúsculas)', () => {
  const h = createProgramsReportsHarness();
  const admin = h.bootstrapAdmin();
  h.rpcOk('syncPrograms', {}, admin.token);
  const admin2Inv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-adm2-p5',
    email: 'admin2.p5@gmail.com',
    fullName: 'Admin Dos P5',
    areaId: 'PLA',
    grants: [{ role: 'admin' }],
  }, admin.token);
  const admin2Token = h.loginDirect('admin2.p5@gmail.com', 'sub-adm2-p5').session;
  h.rpcOk('siac43ProgramApproversSet', {
    operationId: uuid(500),
    principalIds: [admin.adminId, admin2Inv.principalId],
  }, admin.token);

  const custodyToken = 'privateWorkbookSiac43Synthetic';
  const rawName = `Programa Especial ${custodyToken}`;

  const checked = h.rpcOk('siac43CheckProgramName', { name: rawName }, admin.token);
  assert.equal(checked.normalizedKey.includes(custodyToken.toLowerCase()), false,
    `normalizedKey en check no debe filtrar identificador en minúsculas: ${checked.normalizedKey}`);
  assert.equal(checked.normalizedKey, 'programa especial [...]');

  const reqCreated = h.rpcOk('siac43ProgramRequestCreate', {
    operationId: uuid(501),
    kind: 'create',
    name: rawName,
    levelId: 'posgrado',
    facultyId: 'fac-ing',
  }, admin.token);
  const decCreated = h.rpcOk('siac43ProgramRequestDecide', {
    operationId: uuid(502),
    requestId: reqCreated.requestId,
    decision: 'aprobada',
  }, admin2Token);

  const wsAdmin = h.rpcOk('siac43MyWorkspace', {}, admin.token);
  const catProg = wsAdmin.catalog.programs.find(p => p.id === decCreated.resultingProgramId);
  assert.ok(catProg);
  assert.equal(catProg.name.includes(custodyToken), false);
  assert.equal(catProg.normalizedKey.includes(custodyToken.toLowerCase()), false,
    `normalizedKey en catalog.programs no debe filtrar identificador: ${catProg.normalizedKey}`);
  assert.equal(catProg.normalizedKey, 'programa especial [...]');
});

test('6) MEDIO #3: reviewer y approver en Borrador vivo no reciben sectionDetails de secciones no enviadas en summary.programs, pero sí reviewQueue e institutionalPrograms', () => {
  const h = createProgramsReportsHarness();
  const admin = h.bootstrapAdmin();
  h.rpcOk('syncPrograms', {}, admin.token);

  const ingId = 'prog-fe7aa937d845b3bd0dead710';
  const rep = h.rpcOk('createReport', {
    programId: ingId,
    macrostructureId: 'alta-2025',
    title: 'Informe Borrador Vivo Sistemas',
    period: '2026-2',
    reportYear: 2026,
    requestId: uuid(601),
  }, admin.token);

  const revInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-rev-6',
    email: 'revisor.ing6@gmail.com',
    fullName: 'Revisor Ing 6',
    areaId: 'SAC',
    grants: [{ role: 'reviewer', programId: ingId, reportId: rep.id }],
  }, admin.token);
  h.rpcOk('siac43UserInvite', {
    requestId: 'inv-app-6',
    email: 'aprobador.ing6@gmail.com',
    fullName: 'Aprobador Ing 6',
    areaId: 'PLA',
    grants: [{ role: 'approver', programId: ingId, reportId: rep.id }],
  }, admin.token);
  const authInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-auth-6',
    email: 'autor.ing6@gmail.com',
    fullName: 'Autor Ing 6',
    areaId: 'DIR',
    grants: [
      { role: 'author', programId: ingId, reportId: rep.id, sectionId: 'p868' },
      { role: 'author', programId: ingId, reportId: rep.id, sectionId: 'p959' },
    ],
  }, admin.token);

  const revTok = h.loginDirect('revisor.ing6@gmail.com', 'sub-rev-6').session;
  const appTok = h.loginDirect('aprobador.ing6@gmail.com', 'sub-app-6').session;
  const authTok = h.loginDirect('autor.ing6@gmail.com', 'sub-auth-6').session;

  const act = h.rpcOk('workflowActivate', {
    reportId: rep.id,
    reviewerId: revInv.principalId,
    operationId: uuid(602),
  }, admin.token);

  const assignRes = h.rpcOk('siac43AssignMatrix', {
    reportId: rep.id,
    editionId: act.editionId,
    expectedRevision: act.revision,
    operationId: uuid(603),
    assignments: [
      { sectionId: 'p868', assignees: [authInv.principalId], dueDate: '2026-12-15', areaId: 'DIR', aspectIds: [] },
      { sectionId: 'p959', assignees: [authInv.principalId], dueDate: '2026-12-15', areaId: 'DIR', aspectIds: [] },
    ],
  }, admin.token);

  const repView = h.rpcOk('getReport', { reportId: rep.id }, admin.token);
  const sec868 = repView.sections.find(s => s.id === 'p868');
  const sec959 = repView.sections.find(s => s.id === 'p959');

  // Guardar contenido en p868 (enviada a revisión) y p959 (solo en_elaboracion), dejando el resto pendiente
  const sc1 = h.rpcOk('saveContent', {
    reportId: rep.id, editionId: act.editionId, expectedRevision: assignRes.revision,
    operationId: uuid(604), sectionId: 'p868', revision: sec868.revision, content: 'Contenido enviado de Factor 1.',
  }, authTok);
  const sc2 = h.rpcOk('saveContent', {
    reportId: rep.id, editionId: act.editionId, expectedRevision: sc1.revision,
    operationId: uuid(605), sectionId: 'p959', revision: sec959.revision, content: 'Borrador privado no enviado.',
  }, authTok);
  const decElab = h.rpcOk('siac43SectionDecision', {
    reportId: rep.id, editionId: act.editionId, expectedRevision: sc2.revision,
    operationId: uuid(606), sectionId: 'p959', status: 'en_elaboracion', observation: '',
  }, authTok);
  const decSent = h.rpcOk('siac43SectionDecision', {
    reportId: rep.id, editionId: act.editionId, expectedRevision: decElab.revision,
    operationId: uuid(607), sectionId: 'p868', status: 'en_revision', observation: '',
  }, authTok);
  assert.equal(decSent.status, 'en_revision');

  // En Borrador vivo (sin edición congelada), reviewer y approver NO ven sectionDetails de pendiente/en_elaboracion en summary.programs
  for (const [label, tok] of [['reviewer', revTok], ['approver', appTok]]) {
    const ws = h.rpcOk('siac43MyWorkspace', {}, tok);
    const allDetails = ws.summary.programs.flatMap(p => p.sectionDetails || []);
    assert.equal(
      allDetails.some(sd => sd.status === 'pendiente' || sd.status === 'en_elaboracion'),
      false,
      `${label} no debe recibir sectionDetails de secciones en pendiente/en_elaboracion en Borrador vivo`
    );
    assert.equal(ws.summary.programs.some(p => p.reportId === rep.id), false,
      `${label} no debe ver el borrador vivo completo en summary.programs sin edición congelada`);
    assert.ok(ws.reviewQueue.some(q => q.reportId === rep.id && q.sectionId === 'p868' && q.status === 'en_revision'),
      `${label} debe ver secciones en_revision en reviewQueue`);
    assert.deepEqual(ws.institutionalPrograms.map(p => p.id), [ingId],
      `${label} debe seguir viendo su programa en institutionalPrograms`);
  }
});

test('7) BAJO #4 y #5: autorización antes que validación en programas y replay desacoplado de siac43Taxonomy_()', () => {
  const h = createProgramsReportsHarness();
  const admin = h.bootstrapAdmin();
  h.rpcOk('syncPrograms', {}, admin.token);
  const admin2Inv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-adm2-p7',
    email: 'admin2.p7@gmail.com',
    fullName: 'Admin Dos P7',
    areaId: 'PLA',
    grants: [{ role: 'admin' }],
  }, admin.token);
  const admin2Token = h.loginDirect('admin2.p7@gmail.com', 'sub-adm2-p7').session;
  h.rpcOk('siac43ProgramApproversSet', {
    operationId: uuid(700),
    principalIds: [admin.adminId, admin2Inv.principalId],
  }, admin.token);

  const ingId = 'prog-fe7aa937d845b3bd0dead710';
  h.rpcOk('siac43UserInvite', {
    requestId: 'inv-author-7',
    email: 'autor.bajo7@gmail.com',
    fullName: 'Autor Bajo 7',
    areaId: 'DIR',
    grants: [{ role: 'coordination', programId: ingId }],
  }, admin.token);
  const nonAdminTok = h.loginDirect('autor.bajo7@gmail.com', 'sub-bajo-7').session;

  // BAJO #4: no-admin con payload incompleto o malformado recibe NOT_FOUND, nunca INVALID_INPUT
  for (const bad of [{}, { unexpected: true }, { name: '' }, { operationId: 'no-uuid' }]) {
    const rCreate = h.rpc('siac43CreateProgram', bad, nonAdminTok);
    assert.equal(rCreate.ok, false);
    assert.equal(rCreate.error.code, 'NOT_FOUND', `siac43CreateProgram debió dar NOT_FOUND con ${JSON.stringify(bad)}`);

    const rReqCreate = h.rpc('siac43ProgramRequestCreate', bad, nonAdminTok);
    assert.equal(rReqCreate.ok, false);
    assert.equal(rReqCreate.error.code, 'NOT_FOUND', `siac43ProgramRequestCreate debió dar NOT_FOUND con ${JSON.stringify(bad)}`);

    const rCheck = h.rpc('siac43CheckProgramName', bad, nonAdminTok);
    assert.equal(rCheck.ok, false);
    assert.equal(rCheck.error.code, 'NOT_FOUND', `siac43CheckProgramName debió dar NOT_FOUND con ${JSON.stringify(bad)}`);
  }

  // BAJO #5: crear programa custom, luego simular que siac43Taxonomy_() posterior incorpora ese nombre y cambia catálogo
  const customReq = h.rpcOk('siac43ProgramRequestCreate', {
    operationId: uuid(701),
    kind: 'create',
    name: 'Especialización en Derecho Digital',
    levelId: 'posgrado',
    facultyId: 'fac-der',
    snies: '112233',
  }, admin.token);
  const customDec = h.rpcOk('siac43ProgramRequestDecide', {
    operationId: uuid(702),
    requestId: customReq.requestId,
    decision: 'aprobada',
  }, admin2Token);
  const custom = { id: customDec.resultingProgramId };

  const h2 = h.reloadVm();
  const origTaxonomy = h2.ctx.siac43Taxonomy_;
  h2.ctx.siac43Taxonomy_ = function () {
    const base = origTaxonomy();
    return {
      ...base,
      programs: [
        ...base.programs,
        {
          id: custom.id,
          name: 'Especialización en Derecho Digital',
          normalizedKey: 'especializacion en derecho digital',
          levelId: 'posgrado',
          levelName: 'Posgrado',
          facultyId: 'fac-der',
          facultyName: 'Derecho',
        },
      ],
    };
  };

  const admin2 = h2.loginDirect(admin.email, 'sub-admin-1');
  const ws2 = h2.rpcOk('siac43MyWorkspace', {}, admin2.session);
  assert.ok(ws2.catalog.programs.some(p => p.id === custom.id && p.name === 'Especialización en Derecho Digital'));
});
