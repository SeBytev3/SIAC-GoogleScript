'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, createHmac } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const STAGE43_SCRIPT = path.join(ROOT, 'scripts', 'stage-siac43-gmail.cjs');

function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function uuid(n) {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function createSiac44Harness(options = {}) {
  assert.ok(existsSync(STAGE43_SCRIPT), `Falta ${STAGE43_SCRIPT}`);
  const { buildPackage } = require(STAGE43_SCRIPT);
  const pkg = buildPackage(options.buildOptions);

  const owner = options.ownerEmail ?? 'custodio.piloto@gmail.com';
  const founder = options.founderEmail ?? 'siac44fundadordemo@gmail.com';
  const clientId = 'siac44-synthetic.apps.googleusercontent.com';
  const clientSecret = 'synthetic-client-secret';
  const redirectUri = 'https://script.google.com/macros/s/siac44synthetic/exec';

  const initialProps = {
    SIAC_GMAIL_ENABLED: 'false',
    SIAC_GMAIL_SETUP_ENABLED: 'true',
    SIAC_GMAIL_OWNER_EMAIL: owner,
    SIAC_GMAIL_FOUNDER_EMAIL: founder,
    SIAC_GMAIL_SPREADSHEET_ID: 'privateWorkbookSiac44Synthetic',
    SIAC_GMAIL_JOURNAL_ID: 'protectedJournalSiac44Synthetic',
    SIAC_GMAIL_EVIDENCE_FOLDER_ID: 'privateEvidenceSiac44Synthetic',
    SIAC_GMAIL_DOCS_FOLDER_ID: 'privateDocsSiac44Synthetic',
    SIAC_GMAIL_SECRET: '44'.repeat(32),
    SIAC_GMAIL_OAUTH_CLIENT_ID: clientId,
    SIAC_GMAIL_OAUTH_CLIENT_SECRET: clientSecret,
    SIAC_GMAIL_OAUTH_REDIRECT_URI: redirectUri,
    SIAC_GMAIL_POLICY_JSON: JSON.stringify({
      separateDuties: true,
      allowCoassignment: true,
      requiredSectionIds: [],
    }),
    SIAC_GMAIL_DOCS_EXPORT_ENABLED: 'false',
    SIAC_GMAIL_MAIL_ENABLED: String(options.mailEnabled ?? true),
  };
  const props = new Map(Object.entries(initialProps));
  const cacheMap = new Map();
  const state = {
    active: owner,
    effective: owner,
    locked: false,
    sheets: [],
    metadata: [],
    now: options.now ?? Date.parse('2026-11-26T15:00:00.000Z'),
    ACL: new Map(),
    nextTokenClaims: null,
    serial: 0,
    mailQuota: options.mailQuota ?? 100,
    sentEmails: [],
  };

  function parseA1Range(range) {
    const [sheetPart, cellsPart] = range.split('!');
    const match = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(cellsPart);
    const colIdx = letters => letters.split('').reduce((acc, ch) => acc * 26 + ch.charCodeAt(0) - 64, 0) - 1;
    return {
      title: sheetPart,
      startRow: Number(match[2]) - 1,
      startCol: colIdx(match[1]),
      endRow: Number(match[4]) - 1,
      endCol: colIdx(match[3]),
    };
  }

  function applySheetBatch(requests) {
    const sheets = plain(state.sheets);
    const metadata = plain(state.metadata);
    for (const r of requests) {
      if (r.addSheet) {
        const p = r.addSheet.properties;
        if (sheets.some(s => s.properties.title === p.title || (p.sheetId !== undefined && s.properties.sheetId === p.sheetId))) {
          throw new Error('duplicate sheet');
        }
        const nextSheetId = p.sheetId ?? (Math.max(0, ...sheets.map(s => s.properties.sheetId ?? 0)) + 1);
        sheets.push({
          properties: { sheetType: 'GRID', gridProperties: { rowCount: 1000, columnCount: 26 }, ...p, sheetId: nextSheetId },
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
        const target = sheets.find(s => s.properties.sheetId === r.appendDimension.sheetId);
        target.properties.gridProperties.rowCount += r.appendDimension.length;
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
      if (state.now >= entry.expiresAt) { cacheMap.delete(key); return null; }
      return entry.value;
    },
    put(key, value, ttlSeconds) {
      cacheMap.set(key, { value: String(value), expiresAt: state.now + Number(ttlSeconds) * 1000 });
    },
    remove(key) { cacheMap.delete(key); },
  };

  const { generateKeyPairSync, createSign } = require('node:crypto');
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const jwks = { keys: [{ ...jwk, kid: 'k44', alg: 'RS256', use: 'sig' }] };

  function makeIdToken(claims) {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k44', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const signer = createSign('RSA-SHA256');
    signer.update(`${header}.${payload}`);
    return `${header}.${payload}.${signer.sign(privateKey).toString('base64url')}`;
  }

  const ctx = vm.createContext({
    Date: class extends Date {
      static now() { return state.now; }
      constructor(...args) { if (args.length === 0) super(state.now); else super(...args); }
    },
    CacheService: { getScriptCache: () => scriptCache },
    PropertiesService: { getScriptProperties: () => properties },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => { assert.equal(state.locked, false, 'nested ScriptLock'); state.locked = true; return true; },
        releaseLock: () => { assert.equal(state.locked, true, 'releaseLock without lock'); state.locked = false; },
      }),
    },
    Session: {
      getActiveUser: () => ({ getEmail: () => state.active }),
      getEffectiveUser: () => ({ getEmail: () => state.effective }),
    },
    MailApp: {
      getRemainingDailyQuota: () => state.mailQuota,
      sendEmail: message => {
        assert.equal(state.locked, false, 'MailApp.sendEmail debe ejecutarse fuera de ScriptLock');
        if (state.mailQuota < 1) throw new Error('Daily email quota exceeded');
        state.mailQuota--;
        state.sentEmails.push(plain(message));
      },
    },
    HtmlService: {
      createHtmlOutput: html => ({ getContent: () => html, addMetaTag: () => ({ getContent: () => html }) }),
      createTemplateFromFile: () => ({ evaluate: () => ({ addMetaTag: () => ({ getContent: () => '' }) }) }),
    },
    UrlFetchApp: {
      fetch(url) {
        assert.equal(state.locked, false);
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
          assert.equal(state.locked, false);
          const type = id === props.get('SIAC_GMAIL_SPREADSHEET_ID') ? 'spreadsheet' : 'folder';
          return {
            id, mimeType: `application/vnd.google-apps.${type}`, ownedByMe: true, shared: false, trashed: false,
            owners: [{ emailAddress: owner, permissionId: 'owner-perm' }],
          };
        },
      },
      Permissions: {
        list(id) {
          assert.equal(state.locked, false);
          return { permissions: [{ id: 'owner-perm', emailAddress: owner, role: 'owner', type: 'user' }, ...(state.ACL.get(id) || [])] };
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
      formatDate: (date, timeZone, format) => {
        const d = date instanceof Date ? date : new Date(date);
        const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
        const get = t => parts.find(p => p.type === t).value;
        return format === 'yyyy-MM-dd' ? `${get('year')}-${get('month')}-${get('day')}` : d.toISOString();
      },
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
        Values: {
          get(id, range) {
            assert.equal(id, props.get('SIAC_GMAIL_SPREADSHEET_ID'));
            const parsed = parseA1Range(range);
            const sheet = state.sheets.find(s => s.properties.title === parsed.title);
            if (!sheet) throw new Error(`Missing sheet ${range}`);
            const rows = sheet.data[0].rowData ?? [];
            const values = [];
            for (let r = parsed.startRow; r <= parsed.endRow && r < rows.length; r++) {
              const rowVals = rows[r]?.values ?? [];
              const outRow = [];
              for (let c = parsed.startCol; c <= parsed.endCol; c++) outRow.push(rowVals[c]?.userEnteredValue?.stringValue ?? '');
              if (outRow.some(v => v !== '')) values.push(outRow);
            }
            return plain({ range, majorDimension: 'ROWS', values });
          },
          update(resource, id, range) {
            assert.ok(state.locked);
            assert.equal(id, props.get('SIAC_GMAIL_SPREADSHEET_ID'));
            const parsed = parseA1Range(range);
            const sheet = state.sheets.find(s => s.properties.title === parsed.title);
            const grid = sheet.data[0].rowData;
            const inputRows = resource?.values ?? [];
            for (let i = 0; i < inputRows.length; i++) {
              while (grid.length <= parsed.startRow + i) grid.push({ values: [] });
              const row = grid[parsed.startRow + i].values;
              while (row.length < parsed.startCol + inputRows[i].length) row.push({});
              for (let j = 0; j < inputRows[i].length; j++) {
                row[parsed.startCol + j] = { userEnteredValue: { stringValue: String(inputRows[i][j] ?? '') } };
              }
            }
            return { updatedRows: inputRows.length };
          },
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
    DocumentApp: {},
    DriveApp: {},
    Blob: Array,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
  });

  for (const file of pkg) {
    if (file.name.endsWith('.gs')) {
      vm.runInContext(file.bytes.toString('utf8'), ctx, { filename: file.name });
    }
  }

  function loginDirect(email, sub) {
    const verifier = createHash('sha256').update(`proof:${email}:${++state.serial}`).digest('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const began = plain(ctx.authBegin({ challenge }));
    assert.equal(began.ok, true, JSON.stringify(began));
    const url = new URL(began.data.authorizationUrl);
    state.nextTokenClaims = {
      iss: 'https://accounts.google.com',
      aud: clientId,
      azp: clientId,
      sub,
      email,
      email_verified: true,
      nonce: url.searchParams.get('nonce'),
      iat: Math.floor(state.now / 1000),
      exp: Math.floor(state.now / 1000) + 300,
    };
    const html = ctx.doGet({
      parameter: { code: 'auth-code-1', state: url.searchParams.get('state') },
      parameters: { code: ['auth-code-1'], state: [url.searchParams.get('state')] },
    }).getContent();
    const match = /handoff:'([A-Za-z0-9_-]{43})'/.exec(html);
    assert.ok(match, 'callback did not emit handoff');
    const redeemed = plain(ctx.authRedeem({
      attemptId: began.data.attemptId,
      proof: verifier,
      handoff: match[1],
    }));
    assert.equal(redeemed.ok, true, JSON.stringify(redeemed));
    return redeemed.data;
  }

  function bootstrapFounder(email = founder, sub = 'sub-founder-44') {
    ctx.siacGmailInitializeFromEditor_();
    const boot = ctx.siac43FounderBootstrapFromEditor_({
      requestId: 'boot-founder-44', email, fullName: 'Fundadora Superadmin',
    });
    props.set('SIAC_GMAIL_ENABLED', 'true');
    const session = loginDirect(email, sub);
    return { principalId: boot.principalId, token: session.session, email };
  }

  const rpc = (action, payload, token) => plain(ctx.rpc(action, payload, token));
  const rpcOk = (action, payload, token) => {
    const res = rpc(action, payload, token);
    assert.equal(res.ok, true, `RPC ${action} falló: ${JSON.stringify(res)}`);
    return res.data;
  };
  const callOk = (fn, ...args) => {
    const res = plain(ctx[fn](...args));
    assert.equal(res.ok, true, `${fn} falló: ${JSON.stringify(res)}`);
    return res.data;
  };

  return {
    ctx, props, cacheMap, state, founder, owner,
    bootstrapFounder, loginDirect, rpc, rpcOk, callOk,
    advanceClock(ms) { state.now += ms; },
  };
}

test('4.4 Perfiles acumulativos: Consultor, Autor (lectura y edición según sus asignaciones), Gestor separable y Superadministrador sin autoaprobación', () => {
  const h = createSiac44Harness();
  const founder = h.bootstrapFounder();
  h.rpcOk('syncPrograms', {}, founder.token);
  const ingId = 'prog-fe7aa937d845b3bd0dead710';
  const psiId = 'prog-c2b78c90f214c5ec2b2cac23';

  const rIng = h.rpcOk('createReport', {
    programId: ingId, macrostructureId: 'alta-2025', title: 'Informe Ing 4.4', period: '2026-2', reportYear: 2026,
  }, founder.token);
  const rPsi = h.rpcOk('createReport', {
    programId: psiId, macrostructureId: 'alta-2025', title: 'Informe Psi 4.4', period: '2026-2', reportYear: 2026,
  }, founder.token);

  // Las configuraciones anteriores del Gestor conservan el perfil de Planeación.
  const consInv = h.rpcOk('siac43UserInvite', {
    requestId: 'p44-cons', email: 'consultor.psi@gmail.com', fullName: 'Consultora Psi', areaId: 'PLA',
    grants: [{ role: 'consultor', programId: psiId, reportId: rPsi.id }],
  }, founder.token);
  const autInv = h.rpcOk('siac43UserInvite', {
    requestId: 'p44-aut', email: 'autor.global@ucc.edu.co', fullName: 'Autor Institucional', areaId: 'D ING',
    grants: [{ role: 'autor' }],
  }, founder.token);
  const gestorAssignInv = h.rpcOk('siac43UserInvite', {
    requestId: 'p44-g-assign', email: 'gestor.asigna@gmail.com', fullName: 'Gestor Asignación', areaId: 'PLA',
    grants: [{ role: 'gestor_planeacion', capabilities: ['reports', 'assign', 'users', 'model', 'programs'] }],
  }, founder.token);
  const gestorRevInv = h.rpcOk('siac43UserInvite', {
    requestId: 'p44-g-rev', email: 'gestor.revisa@gmail.com', fullName: 'Gestor Revisión', areaId: 'SAC',
    grants: [{ role: 'gestor_planeacion', capabilities: ['review'] }],
  }, founder.token);

  // El Gestor puede invitar a otro gestor. La propiedad institucional sigue protegida.
  const gestorAssignToken = h.loginDirect('gestor.asigna@gmail.com', 'sub-g-assign').session;
  const gestorRevToken = h.loginDirect('gestor.revisa@gmail.com', 'sub-g-rev').session;
  const consToken = h.loginDirect('consultor.psi@gmail.com', 'sub-cons').session;

  assert.equal(h.rpc('siac43UserInvite', {
    requestId: 'g-esc-super', email: 'otro.super@ucc.edu.co', fullName: 'No', areaId: 'PLA',
    grants: [{ role: 'superadministrador' }],
  }, gestorAssignToken).ok, false);
  assert.equal(h.rpc('siac43UserInvite', {
    requestId: 'g-invita-gestor', email: 'otro.gestor@ucc.edu.co', fullName: 'Otro Gestor', areaId: 'PLA',
    grants: [{ role: 'gestor_planeacion' }],
  }, gestorRevToken).ok, true);
  assert.equal(h.rpcOk('siac43MyWorkspace', { includeBundle: true }, gestorRevToken).profile.isAdmin, true);
  const light = h.rpcOk('siac43MyWorkspace', { includeBundle: true, includeAdministration: false }, gestorRevToken);
  assert.equal(light.bundle.reportBundle, true);
  assert.equal(light.bundle.users, undefined);
  assert.equal(light.bundle.programGovernance, undefined);
  assert.equal(h.rpc('siac43MyWorkspace', { scope: 'administration' }, consToken).ok, false);
  assert.ok(h.rpcOk('siac43MyWorkspace', { scope: 'administration' }, gestorRevToken).users.principals.length);

  // Activar rIng usando gestor de asignación como coordinador y gestor de revisión como revisor elegible
  const workflowBeforeActivation = h.rpcOk('workflowGet', { reportId: rIng.id }, gestorAssignToken);
  assert.equal(workflowBeforeActivation.canConfigureReviewer, true);
  assert.equal(workflowBeforeActivation.canActivate, true);
  assert.ok(workflowBeforeActivation.reviewerCandidates.some(c => c.id === gestorRevInv.principalId));
  const wf = h.rpcOk('workflowActivate', {
    reportId: rIng.id, reviewerId: gestorRevInv.principalId, operationId: uuid(101),
  }, gestorAssignToken);

  // Gestor con capacidad 'assign' asigna p868 al Autor institucional (autor.global@ucc.edu.co) y p959 al Superadmin
  const assignRes = h.rpcOk('siac43AssignMatrix', {
    reportId: rIng.id, editionId: wf.editionId, expectedRevision: wf.revision, operationId: uuid(102),
    assignments: [
      { sectionId: 'p868', leaderId: autInv.principalId, supportIds: [], dueDate: '2027-04-10', areaId: 'D ING', aspectIds: ['ASP-01'] },
      { sectionId: 'p959', leaderId: founder.principalId, supportIds: [], dueDate: '2027-04-11', areaId: 'PLA', aspectIds: ['ASP-53'] },
    ],
  }, gestorAssignToken);

  // Consultor solo lee Psicología (incluso borrador), NO Ingeniería ni puede editar
  const wsCons = h.rpcOk('siac43MyWorkspace', { includeBundle: true }, consToken);
  assert.equal(wsCons.summary.programs.length, 1);
  assert.equal(wsCons.summary.programs[0].programId, psiId);
  assert.equal(h.rpc('workflowGet', { reportId: rIng.id }, consToken).ok, false);
  assert.equal(h.rpc('workflowGet', { reportId: rPsi.id }, consToken).ok, true);
  assert.equal(h.rpc('saveContent', {
    reportId: rPsi.id, editionId: uuid(999), expectedRevision: 0, operationId: uuid(104),
    sectionId: 'p868', revision: 1, content: 'Intento escritura consultor',
  }, consToken).ok, false);

  // Autor institucional ingresa por código temporal + cambio obligatorio de contraseña
  const reqCode = h.callOk('authLocalRequestCode', { email: 'autor.global@ucc.edu.co' });
  assert.equal(reqCode.accepted, true);
  const inviteMail = h.state.sentEmails.filter(m => m.to === 'autor.global@ucc.edu.co').pop();
  assert.ok(inviteMail, 'Debe enviar código temporal por correo');
  const codeMatch = /\b(\d{6})\b/.exec(inviteMail.body);
  assert.ok(codeMatch, 'Debe incluir código aleatorio de 6 dígitos');

  const firstVerify = h.callOk('authLocalVerifyCode', { email: 'autor.global@ucc.edu.co', code: codeMatch[1] });
  assert.equal(firstVerify.mustChangePassword, true);
  // Sesión restringida NO puede consultar espacio de trabajo ni informes
  assert.equal(h.rpc('siac43MyWorkspace', {}, firstVerify.session).ok, false);

  const changed = h.callOk('authLocalChangePassword', {
    token: firstVerify.session, newPassword: 'ClaveSeguraUCC_2026!',
  });
  assert.ok(changed.session);
  assert.equal(h.rpc('siac43MyWorkspace', {}, firstVerify.session).ok, false, 'sesión temporal previa debe quedar revocada');
  const autToken = changed.session;

  const wsAut = h.rpcOk('siac43MyWorkspace', { includeBundle: true }, autToken);
  assert.deepEqual(plain(wsAut.summary.programs.map(item => item.reportId)), [rIng.id]);
  assert.ok(wsAut.myTasks.some(t => t.sectionId === 'p868'));
  assert.equal(wsAut.myTasks.some(t => t.sectionId === 'p959'), false);
  assert.equal(h.rpc('workflowGet', { reportId: rPsi.id }, autToken).ok, false);
  const authorReport = h.rpcOk('getReport', { reportId: rIng.id }, autToken);
  const assignedParent = authorReport.sections.find(item => item.id === 'p868');
  assert.ok(assignedParent?.canEdit);
  assert.deepEqual(plain(assignedParent.responsibility), { inherited: false, names: ['Autor Institucional'] });
  const assignedChild = authorReport.sections.find(item => item.parentId === assignedParent.id);
  assert.deepEqual(plain(assignedChild.responsibility), { inherited: true, names: ['Autor Institucional'] });
  assert.ok(authorReport.sections.some(item => item.contextOnly));
  assert.ok(authorReport.sections.filter(item => item.contextOnly).every(item => !Object.hasOwn(item, 'content')));
  assert.ok(!authorReport.sections.some(item => item.id === 'p959'));

  // Autor edita y envía p868 a revisión; NO puede editar p959 ni aprobar p868
  const saveAut = h.rpcOk('saveContent', {
    reportId: rIng.id, editionId: wf.editionId, expectedRevision: assignRes.revision, operationId: uuid(105),
    sectionId: 'p868', revision: 1, content: 'Contenido válido del autor institucional.',
  }, autToken);
  const subAut = h.rpcOk('siac43SectionDecision', {
    reportId: rIng.id, editionId: wf.editionId, expectedRevision: saveAut.revision, operationId: uuid(106),
    sectionId: 'p868', status: 'en_revision', observation: '',
  }, autToken);
  assert.equal(subAut.status, 'en_revision');
  assert.equal(h.rpc('saveContent', {
    reportId: rIng.id, editionId: wf.editionId, expectedRevision: subAut.revision, operationId: uuid(107),
    sectionId: 'p959', revision: 1, content: 'No asignada al autor',
  }, autToken).ok, false);

  // Un Gestor puede decidir sobre el envío de otro autor.
  const appRev = h.rpcOk('siac43SectionDecision', {
    reportId: rIng.id, editionId: wf.editionId, expectedRevision: subAut.revision, operationId: uuid(108),
    sectionId: 'p868', status: 'aprobado', observation: '',
  }, gestorAssignToken);
  assert.equal(appRev.status, 'aprobado');

  // Superadministrador conserva acceso global pero NO puede autoaprobar su propia sección (p959)
  const saveFounder = h.rpcOk('saveContent', {
    reportId: rIng.id, editionId: wf.editionId, expectedRevision: appRev.revision, operationId: uuid(110),
    sectionId: 'p959', revision: 1, content: 'Texto del superadmin',
  }, founder.token);
  const subFounder = h.rpcOk('siac43SectionDecision', {
    reportId: rIng.id, editionId: wf.editionId, expectedRevision: saveFounder.revision, operationId: uuid(111),
    sectionId: 'p959', status: 'en_revision', observation: '',
  }, founder.token);
  const selfApprove = h.rpc('siac43SectionDecision', {
    reportId: rIng.id, editionId: wf.editionId, expectedRevision: subFounder.revision, operationId: uuid(112),
    sectionId: 'p959', status: 'aprobado', observation: '',
  }, founder.token);
  assert.equal(selfApprove.ok, false);
  assert.equal(selfApprove.error.code, 'FORBIDDEN');

  // Retirar perfil 'autor' y agregar 'consultor': preserva asignaciones históricas, bloquea edición e invalida sesión previa
  h.rpcOk('siac43UserUpdate', {
    requestId: 'p44-upd-aut-to-cons', principalId: autInv.principalId, fullName: 'Autor Institucional', areaId: 'D ING',
    grants: [{ role: 'consultor', programId: ingId, reportId: rIng.id }],
  }, founder.token);
  assert.equal(h.rpc('siac43MyWorkspace', {}, autToken).ok, false, 'retirar perfil invalida sesión activa');
  const nextAutLogin = h.callOk('authLocalLogin', { email: 'autor.global@ucc.edu.co', password: 'ClaveSeguraUCC_2026!' });
  assert.equal(h.rpc('saveContent', {
    reportId: rIng.id, editionId: wf.editionId, expectedRevision: subFounder.revision, operationId: uuid(113),
    sectionId: 'p868', revision: 2, content: 'Intento tras retirar autor',
  }, nextAutLogin.session).ok, false);
  // Al volver a asignar ambos perfiles (consultor + autor), conserva su asignación y puede operar sin duplicar identidad
  h.rpcOk('siac43UserUpdate', {
    requestId: 'p44-upd-restore-aut', principalId: autInv.principalId, fullName: 'Autor Institucional', areaId: 'D ING',
    grants: [{ role: 'consultor', programId: psiId }, { role: 'autor' }],
  }, founder.token);
  const restoredLogin = h.callOk('authLocalLogin', { email: 'autor.global@ucc.edu.co', password: 'ClaveSeguraUCC_2026!' });
  const wsRestored = h.rpcOk('siac43MyWorkspace', {}, restoredLogin.session);
  assert.ok(wsRestored.myTasks.some(t => t.sectionId === 'p868'), 'las asignaciones del autor se preservan al cambiar perfiles');
  assert.equal(consInv.principalId !== autInv.principalId, true);
});

test('4.4 Autenticación local: código 6 dígitos único/caduca/máx intentos en Sheets, recuperación revoca sesiones y protege admins', () => {
  const h = createSiac44Harness();
  const founder = h.bootstrapFounder();
  h.rpcOk('syncPrograms', {}, founder.token);

  h.rpcOk('siac43UserInvite', {
    requestId: 'loc-u1', email: 'persona.externa@outlook.com', fullName: 'Externa UCC', areaId: 'PLA',
    grants: [{ role: 'autor' }],
  }, founder.token);
  h.rpcOk('siac43UserInvite', {
    requestId: 'loc-adm', email: 'gestor.protegido@ucc.edu.co', fullName: 'Gestor Protegido', areaId: 'PLA',
    grants: [{ role: 'gestor_planeacion' }],
  }, founder.token);

  // Correo no registrado devuelve respuesta uniforme sin enviar correo
  const sentBeforeUnknown = h.state.sentEmails.length;
  const unknownReq = h.callOk('authLocalRequestCode', { email: 'desconocido@ucc.edu.co' });
  assert.equal(unknownReq.accepted, true);
  assert.equal(h.state.sentEmails.length, sentBeforeUnknown);

  // Solicitar código para usuario autorizado -> limpiar caché no pierde intentos ni código (Sheets durable)
  h.callOk('authLocalRequestCode', { email: 'persona.externa@outlook.com' });
  const mail1 = h.state.sentEmails.filter(m => m.to === 'persona.externa@outlook.com').pop();
  const code1 = /\b(\d{6})\b/.exec(mail1.body)[1];

  // 5 intentos fallidos invalidan el código incluso tras limpiar CacheService
  for (let i = 0; i < 5; i++) {
    h.cacheMap.clear();
    const bad = plain(h.ctx.authLocalVerifyCode({ email: 'persona.externa@outlook.com', code: '000000' }));
    assert.equal(bad.ok, false);
  }
  const exhausted = plain(h.ctx.authLocalVerifyCode({ email: 'persona.externa@outlook.com', code: code1 }));
  assert.equal(exhausted.ok, false, 'código agotado tras 5 fallos no puede usarse');

  // Nuevo código tras espera de 65s -> caduca a los 11 min
  h.advanceClock(65 * 1000);
  h.callOk('authLocalRequestCode', { email: 'persona.externa@outlook.com' });
  const code2 = /\b(\d{6})\b/.exec(h.state.sentEmails.filter(m => m.to === 'persona.externa@outlook.com').pop().body)[1];
  h.advanceClock(11 * 60 * 1000);
  assert.equal(plain(h.ctx.authLocalVerifyCode({ email: 'persona.externa@outlook.com', code: code2 })).ok, false);

  // Código válido -> single-use + cambio obligatorio de contraseña
  h.callOk('authLocalRequestCode', { email: 'persona.externa@outlook.com' });
  const code3 = /\b(\d{6})\b/.exec(h.state.sentEmails.filter(m => m.to === 'persona.externa@outlook.com').pop().body)[1];
  const ver3 = h.callOk('authLocalVerifyCode', { email: 'persona.externa@outlook.com', code: code3 });
  assert.equal(plain(h.ctx.authLocalVerifyCode({ email: 'persona.externa@outlook.com', code: code3 })).ok, false, 'uso único');
  const setPass = h.callOk('authLocalChangePassword', { token: ver3.session, newPassword: 'PrimeraClaveValida_99' });
  const oldSession = setPass.session;
  assert.equal(h.rpc('siac43MyWorkspace', {}, oldSession).ok, true);

  // Recuperación por correo: revoca sesiones previas, no inicia sesión automática, y no aplica a cuentas admin/gestor
  const admSentBefore = h.state.sentEmails.length;
  assert.equal(h.callOk('authLocalRecoverRequest', { email: 'gestor.protegido@ucc.edu.co' }).accepted, true);
  assert.equal(h.state.sentEmails.length, admSentBefore, 'cuentas privilegiadas no permiten autorrecuperación solo por correo');

  h.advanceClock(65 * 1000);
  h.callOk('authLocalRecoverRequest', { email: 'persona.externa@outlook.com' });
  const recCode = /\b(\d{6})\b/.exec(h.state.sentEmails.filter(m => m.to === 'persona.externa@outlook.com').pop().body)[1];
  const recConfirm = h.callOk('authLocalRecoverConfirm', {
    email: 'persona.externa@outlook.com', code: recCode, newPassword: 'NuevaClaveRecuperada_2026',
  });
  assert.equal(recConfirm.session, undefined, 'recuperación no debe iniciar sesión automática');
  assert.equal(h.rpc('siac43MyWorkspace', {}, oldSession).ok, false, 'recuperación debe revocar sesiones vigentes');
  assert.equal(plain(h.ctx.authLocalLogin({ email: 'persona.externa@outlook.com', password: 'PrimeraClaveValida_99' })).ok, false);
  const newLogin = h.callOk('authLocalLogin', { email: 'persona.externa@outlook.com', password: 'NuevaClaveRecuperada_2026' });
  assert.equal(h.rpc('siac43MyWorkspace', {}, newLogin.session).ok, true);
});

test('4.4 Seguridad ANYONE_ANONYMOUS: presupuesto global OTP durable, cuota reservada, tamper HMAC fail-closed y paquete GAS', () => {
  const { buildPackage } = require(STAGE43_SCRIPT);
  const { assertGasCompatibility } = require(path.join(ROOT, 'profiles', 'gmail42', 'integration', 'gas-syntax-guard.cjs'));

  const defPkg = buildPackage();
  assertGasCompatibility(defPkg);
  const defManifest = JSON.parse(defPkg.find(f => f.name === 'appsscript.json').bytes.toString('utf8'));
  assert.equal(defManifest.webapp.access, 'ANYONE');
  assert.equal(defManifest.oauthScopes.includes('https://www.googleapis.com/auth/script.send_mail'), false);

  const anonPkg = buildPackage({ withMail: true, withAnonymous: true });
  assertGasCompatibility(anonPkg);
  const anonManifest = JSON.parse(anonPkg.find(f => f.name === 'appsscript.json').bytes.toString('utf8'));
  assert.equal(anonManifest.webapp.access, 'ANYONE_ANONYMOUS');
  assert.equal(anonManifest.webapp.executeAs, 'USER_DEPLOYING');
  assert.equal(anonManifest.oauthScopes.includes('https://www.googleapis.com/auth/script.send_mail'), true);

  const indexHtml = anonPkg.find(f => f.name === 'GmailIndex.html').bytes.toString('utf8');
  const clientHtml = anonPkg.find(f => f.name === 'GmailClient.html').bytes.toString('utf8');
  for (const id of ['local-login-form', 'local-request-code-form', 'local-verify-code-form',
    'local-change-password-form', 'local-recover-request-form', 'local-recover-confirm-form',
    'invite-profiles-host', 'edit-profiles-host']) {
    assert.ok(indexHtml.includes(id), `Falta ${id} en GmailIndex.html`);
  }
  assert.doesNotMatch(indexHtml + clientHtml, /@actors\.siac\.invalid|GOCSPX-|AIza[A-Za-z0-9_-]{20,}/);

  // Presupuesto global OTP (máximo 25/hora) y reserva >10 de cuota diaria
  const h = createSiac44Harness({ mailEnabled: true, mailQuota: 100 });
  const founder = h.bootstrapFounder();
  h.rpcOk('syncPrograms', {}, founder.token);
  for (let i = 1; i <= 26; i++) {
    h.rpcOk('siac43UserInvite', {
      requestId: `cap-u-${i}`, email: `usuario${i}@ucc.edu.co`, fullName: `Usuario ${i}`, areaId: 'PLA',
      grants: [{ role: 'autor' }],
    }, founder.token);
  }
  const before = h.state.sentEmails.length;
  for (let i = 1; i <= 26; i++) {
    const res = h.callOk('authLocalRequestCode', { email: `usuario${i}@ucc.edu.co` });
    assert.equal(res.accepted, true);
  }
  assert.equal(h.state.sentEmails.length - before, 25, 'no debe emitir más de 25 códigos OTP por hora globalmente');

  // Reserva >10 cuota diaria: si quedan <=10 correos diarios, no gasta cuota operativa en códigos
  const hLow = createSiac44Harness({ mailEnabled: true, mailQuota: 10 });
  const fLow = hLow.bootstrapFounder();
  hLow.rpcOk('siac43UserInvite', {
    requestId: 'low-q-u1', email: 'baja.cuota@ucc.edu.co', fullName: 'Baja Cuota', areaId: 'PLA',
    grants: [{ role: 'autor' }],
  }, fLow.token);
  const lowBefore = hLow.state.sentEmails.length;
  hLow.callOk('authLocalRequestCode', { email: 'baja.cuota@ucc.edu.co' });
  assert.equal(hLow.state.sentEmails.length, lowBefore, 'cuota <=10 reservada para avisos operativos');

  // Tamper HMAC en SIAC_LOCAL_AUTH falla cerrado
  const authSheet = h.state.sheets.find(s => s.properties.title === 'SIAC_LOCAL_AUTH');
  assert.ok(authSheet);
  const row = authSheet.data[0].rowData[1];
  const sealed = JSON.parse(row.values[1].userEnteredValue.stringValue);
  sealed.tag = 'A'.repeat(43);
  row.values[1].userEnteredValue.stringValue = JSON.stringify(sealed);
  assert.equal(plain(h.ctx.authLocalLogin({ email: 'usuario1@ucc.edu.co', password: 'CualquierClave123!' })).ok, false);
});

test('El vencimiento en Bogotá impide editar, permite decidir y la ampliación reabre la edición', () => {
  const h = createSiac44Harness({ now: Date.parse('2026-11-27T04:58:00Z'), mailEnabled: false });
  const admin = h.bootstrapFounder().token;
  h.rpcOk('syncPrograms', {}, admin);
  const programId = 'prog-fe7aa937d845b3bd0dead710';
  const { id: reportId } = h.rpcOk('createReport', {
    programId, macrostructureId: 'alta-2025', title: 'Prueba de plazos', period: '2026-2', reportYear: 2026,
  }, admin);
  const invite = (email, role) => h.rpcOk('siac43UserInvite', {
    requestId: 'plazos-' + role, email, fullName: 'Usuario de pruebas', areaId: 'PLA', grants: [{ role }],
  }, admin);
  const authorPerson = invite('plazos.autor@gmail.com', 'autor');
  const reviewerPerson = invite('plazos.gestor@gmail.com', 'gestor_planeacion');
  const author = h.loginDirect('plazos.autor@gmail.com', 'sub-plazos-autor').session;
  const reviewer = h.loginDirect('plazos.gestor@gmail.com', 'sub-plazos-gestor').session;
  const flow = h.rpcOk('workflowActivate', { reportId, reviewerId: reviewerPerson.principalId, operationId: uuid(701) }, admin);
  let revision = flow.revision;
  const base = { reportId, editionId: flow.editionId };
  const command = (n, input) => ({ ...base, expectedRevision: revision, operationId: uuid(n), ...input });
  const write = (action, n, input, token) => {
    const result = h.rpcOk(action, command(n, input), token);
    revision = result.revision;
    return result;
  };
  const sections = ['p868', 'p959'];
  write('siac43AssignMatrix', 702, {
    assignments: sections.map(sectionId => ({
      sectionId, leaderId: authorPerson.principalId, dueDate: '2026-11-26', areaId: 'PLA', aspectIds: [],
    })),
  }, admin);
  const firstSave = command(703, { sectionId: sections[0], revision: 1, content: 'Guardado el día del vencimiento.' });
  const firstReceipt = h.rpcOk('saveContent', firstSave, author);
  revision = firstReceipt.revision;
  write('siac43SectionDecision', 704, { sectionId: sections[0], status: 'en_revision' }, author);
  const pendingSend = { sectionId: sections[1], status: 'en_revision', content: 'Texto enviado sin guardar antes.' };
  const stale = h.rpc('siac43SectionDecision', command(705, { ...pendingSend, contentRevision: 0 }), author);
  assert.equal(stale.error?.code, 'CONFLICT');
  const second = h.rpcOk('getReport', { reportId }, author).sections.find(item => item.id === sections[1]);
  assert.equal(second.content, '');
  assert.equal(write('siac43SectionDecision', 706, { ...pendingSend, contentRevision: 1 }, author).sectionRevision, 2);

  h.advanceClock(3 * 60 * 1000);
  const queue = h.rpcOk('siac43MyWorkspace', { scope: 'review' }, reviewer).reviewQueue;
  for (const sectionId of sections) assert.ok(queue.some(item => item.sectionId === sectionId));
  assert.equal(queue.find(item => item.sectionId === sections[1]).content, pendingSend.content);
  write('siac43SectionDecision', 707, {
    sectionId: sections[0], status: 'requiere_ajustes', observation: 'Revisar el texto.',
  }, reviewer);
  write('siac43SectionDecision', 708, { sectionId: sections[1], status: 'aprobado' }, reviewer);
  assert.equal(h.rpcOk('saveContent', firstSave, author).revision, firstReceipt.revision);
  const scope = { ...base, programId, sectionId: sections[0] };
  const getSection = () => h.rpcOk('getReport', { reportId }, author).sections.find(item => item.id === scope.sectionId);
  const tracked = h.rpcOk('siac43MyWorkspace', { scope: 'revision', reportId }, author);
  assert.equal(tracked.revision, revision);
  assert.equal(tracked.editionId, flow.editionId);
  const returned = getSection();
  assert.equal(returned.deadline.overdue, true);
  assert.equal(returned.canEdit, false);
  assert.equal(returned.reviewStatus, 'requiere_ajustes');
  assert.equal(returned.reviewObservation, 'Revisar el texto.');
  const blocked = h.rpc('saveContent', command(709, { sectionId: scope.sectionId, revision: 2, content: 'Cambio fuera del plazo.' }), author);
  assert.equal(blocked.error?.code, 'CONFLICT');
  assert.match(blocked.error.message, /plazo/);

  const deadline = h.rpcOk('siac42DeadlineGet', scope, author);
  const deadlineCommand = {
    ...scope, expectedAssignmentId: deadline.assignmentId, expectedDueDate: deadline.dueDate,
  };
  const request = write('siac42DeadlineRequest', 710, {
    ...deadlineCommand, newDueDate: '2026-12-02', justification: 'Finalizar el ajuste solicitado.',
  }, author);
  assert.equal(getSection().canEdit, false);
  assert.equal(h.rpc('siac42DeadlineInbox', {}, author).ok, false);
  const inbox = () => h.rpcOk('siac42DeadlineInbox', {}, reviewer).items;
  const item = inbox().find(row => row.requestId === request.requestId);
  assert.equal(item.expectedRevision, revision);
  assert.equal(item.expectedDueDate, deadline.dueDate);
  assert.equal(item.expectedAssignmentId, deadline.assignmentId);
  write('siac42DeadlineDecide', 711, {
    ...scope, requestId: item.requestId, decision: 'approve',
    expectedAssignmentId: item.expectedAssignmentId, expectedDueDate: item.expectedDueDate,
  }, reviewer);
  assert.ok(!inbox().some(row => row.requestId === request.requestId));
  const reopened = getSection();
  assert.equal(reopened.deadline.overdue, false);
  assert.equal(reopened.canEdit, true);
  write('saveContent', 712, { sectionId: scope.sectionId, revision: reopened.revision, content: 'Corrección tras la ampliación.' }, author);
  const secondRequest = write('siac42DeadlineRequest', 713, {
    ...deadlineCommand, expectedDueDate: item.newDueDate, newDueDate: '2026-12-09', justification: 'Solicitar nueva fecha.',
  }, author);
  const pending = inbox().find(row => row.requestId === secondRequest.requestId);
  write('siac42DeadlineDecide', 714, {
    ...scope, requestId: pending.requestId, decision: 'reject',
    expectedAssignmentId: pending.expectedAssignmentId, expectedDueDate: pending.expectedDueDate,
  }, admin);
  assert.ok(!inbox().some(row => row.requestId === secondRequest.requestId));
  assert.equal(h.rpcOk('siac42DeadlineGet', scope, author).dueDate, item.newDueDate);
});
