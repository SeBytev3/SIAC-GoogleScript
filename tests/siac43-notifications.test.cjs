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
const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'siac43-notify-kid', alg: 'RS256', use: 'sig' };
const jwks = { keys: [jwk] };
const jwtHeader = { alg: 'RS256', kid: jwk.kid, typ: 'JWT' };
const encodeB64Url = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
const makeIdToken = (claims, key = pair.privateKey) => {
  const input = `${encodeB64Url(jwtHeader)}.${encodeB64Url(claims)}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')}`;
};

function parseA1Range(range) {
  const bang = range.indexOf('!');
  const title = bang >= 0 ? range.slice(0, bang).replace(/^'|'$/g, '') : range;
  const coords = bang >= 0 ? range.slice(bang + 1) : 'A1:B251';
  const match = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/i.exec(coords);
  if (!match) throw new Error(`Invalid A1 range: ${range}`);
  const colToIdx = letters => {
    let idx = 0;
    for (const ch of letters.toUpperCase()) idx = idx * 26 + (ch.charCodeAt(0) - 64);
    return idx - 1;
  };
  const startCol = colToIdx(match[1]);
  const startRow = Number(match[2]) - 1;
  const endCol = match[3] ? colToIdx(match[3]) : startCol;
  const endRow = match[4] ? Number(match[4]) - 1 : startRow;
  return { title, startRow, startCol, endRow, endCol };
}

function createNotificationsHarness(options = {}) {
  assert.ok(existsSync(STAGE43_SCRIPT), `Falta ${STAGE43_SCRIPT}`);
  assert.ok(existsSync(STAGE43_MODULE), `Falta ${STAGE43_MODULE}`);
  assert.ok(existsSync(DOMAIN43_FILE), `Falta ${DOMAIN43_FILE}`);

  const { buildPackage } = require(STAGE43_SCRIPT);
  const pkg = buildPackage(options.buildOptions);

  const owner = options.ownerEmail ?? 'custodio.piloto@gmail.com';
  const founder = options.founderEmail ?? 'siac44fundadordemo@gmail.com';
  const clientId = 'siac43-synthetic.apps.googleusercontent.com';
  const clientSecret = 'synthetic-client-secret';
  const redirectUri = 'https://script.google.com/macros/s/siac43synthetic/exec';

  const initialProps = {
    SIAC_GMAIL_ENABLED: 'false',
    SIAC_GMAIL_SETUP_ENABLED: 'true',
    SIAC_GMAIL_OWNER_EMAIL: owner,
    SIAC_GMAIL_FOUNDER_EMAIL: founder,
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
  };
  if (options.mailEnabled !== undefined) {
    initialProps.SIAC_GMAIL_MAIL_ENABLED = String(options.mailEnabled);
  }
  const props = new Map(Object.entries(initialProps));

  const cacheMap = new Map();
  const state = {
    active: owner,
    effective: owner,
    locked: false,
    sheets: [],
    metadata: [],
    now: options.now ?? Date.parse('2026-11-23T15:00:00.000Z'),
    ACL: new Map(),
    nextTokenClaims: null,
    serial: 0,
    mailQuota: options.mailQuota ?? 100,
    mailFailures: 0,
    mailAttempts: 0,
    sentEmails: [],
  };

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
      constructor(...args) {
        if (args.length === 0) super(state.now);
        else super(...args);
      }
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
    MailApp: {
      getRemainingDailyQuota: () => state.mailQuota,
      sendEmail: (message) => {
        assert.equal(state.locked, false, 'MailApp.sendEmail debe ejecutarse fuera de ScriptLock');
        state.mailAttempts++;
        if (state.mailFailures > 0) {
          state.mailFailures--;
          throw new Error('simulated mail failure');
        }
        if (state.mailQuota < 1) throw new Error('Daily email quota exceeded');
        state.mailQuota--;
        state.sentEmails.push(plain(message));
      },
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
      formatDate: (date, timeZone, format) => {
        const d = date instanceof Date ? date : new Date(date);
        if (format === 'yyyy-MM-dd') {
          const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
          }).formatToParts(d);
          const get = t => parts.find(p => p.type === t).value;
          return `${get('year')}-${get('month')}-${get('day')}`;
        }
        throw new Error(`Unsupported formatDate pattern in test double: ${format}`);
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
            if (!sheet) throw new Error(`Unable to parse range: ${range}`);
            const rows = sheet.data[0].rowData ?? [];
            const values = [];
            for (let r = parsed.startRow; r <= parsed.endRow && r < rows.length; r++) {
              const rowVals = rows[r]?.values ?? [];
              const outRow = [];
              for (let c = parsed.startCol; c <= parsed.endCol; c++) {
                outRow.push(rowVals[c]?.userEnteredValue?.stringValue ?? '');
              }
              if (outRow.some(v => v !== '')) values.push(outRow);
            }
            return plain({ range, majorDimension: 'ROWS', values });
          },
          update(resource, id, range) {
            assert.ok(state.locked, 'Values.update requires ScriptLock');
            assert.equal(id, props.get('SIAC_GMAIL_SPREADSHEET_ID'));
            const parsed = parseA1Range(range);
            const sheet = state.sheets.find(s => s.properties.title === parsed.title);
            if (!sheet) throw new Error(`Sheet not found: ${parsed.title}`);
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
  });

  for (const { name, bytes } of pkg) {
    if (name.endsWith('.gs')) {
      vm.runInContext(bytes.toString('utf8'), ctx, { filename: name });
    }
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
    const redeemed = plain(ctx.authRedeem({ attemptId: began.data.attemptId, proof, handoff: match[1] }));
    assert.equal(redeemed.ok, true, `authRedeem failed: ${JSON.stringify(redeemed)}`);
    return { ...redeemed.data, html };
  }

  function bootstrapFounder(email = founder, sub = 'sub-founder-1') {
    assert.equal(ctx.siacGmailInitializeFromEditor_().status, 'initialized');
    const boot = ctx.siac43FounderBootstrapFromEditor_({
      requestId: 'founder-boot-1',
      email,
      fullName: 'Fundador Demo SIAC',
    });
    assert.ok(boot);
    props.set('SIAC_GMAIL_ENABLED', 'true');
    const session = loginDirect(email, sub);
    return { principalId: boot.principalId ?? session.principalId, token: session.session, email };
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
    founder,
    redirectUri,
    bootstrapFounder,
    loginDirect,
    rpc,
    rpcOk,
    advanceClock(ms) { state.now += ms; },
  };
}

function setupScenario(h) {
  const founder = h.bootstrapFounder();
  h.rpcOk('syncPrograms', {}, founder.token);
  const ingId = 'prog-fe7aa937d845b3bd0dead710';
  const psiId = 'prog-c2b78c90f214c5ec2b2cac23';

  const coordIng = h.rpcOk('siac43UserInvite', {
    requestId: 'sc-coord-ing', email: 'coord.ing@gmail.com', fullName: 'Coordinación Ingeniería',
    areaId: 'D ING', grants: [{ role: 'coordination', programId: ingId }],
  }, founder.token);
  const coordPsi = h.rpcOk('siac43UserInvite', {
    requestId: 'sc-coord-psi', email: 'coord.psi@gmail.com', fullName: 'Coordinación Psicología',
    areaId: 'D PSI', grants: [{ role: 'coordination', programId: psiId }],
  }, founder.token);

  const coordIngToken = h.loginDirect('coord.ing@gmail.com', 'sub-coord-ing').session;
  const coordPsiToken = h.loginDirect('coord.psi@gmail.com', 'sub-coord-psi').session;

  const rIng = h.rpcOk('createReport', {
    programId: ingId, macrostructureId: 'alta-2025',
    title: 'Autoevaluación Ingeniería 2026', period: '2026-2', reportYear: 2026,
  }, coordIngToken);
  const rPsi = h.rpcOk('createReport', {
    programId: psiId, macrostructureId: 'alta-2025',
    title: 'Autoevaluación Psicología 2026', period: '2026-2', reportYear: 2026,
  }, coordPsiToken);

  const revIng = h.rpcOk('siac43UserInvite', {
    requestId: 'sc-rev-ing', email: 'rev.ing@gmail.com', fullName: 'Revisor Ing',
    areaId: 'SAC', grants: [{ role: 'reviewer', programId: ingId, reportId: rIng.id }],
  }, founder.token);
  const appIng = h.rpcOk('siac43UserInvite', {
    requestId: 'sc-app-ing', email: 'app.ing@gmail.com', fullName: 'Aprobador Ing',
    areaId: 'PLA', grants: [{ role: 'approver', programId: ingId, reportId: rIng.id }],
  }, founder.token);
  const leader1 = h.rpcOk('siac43UserInvite', {
    requestId: 'sc-l1', email: 'lider.f1@gmail.com', fullName: 'Líder Factor 1',
    areaId: 'DIR', grants: [{ role: 'author', programId: ingId, reportId: rIng.id, sectionId: 'p868' }],
  }, founder.token);
  const support1 = h.rpcOk('siac43UserInvite', {
    requestId: 'sc-s1', email: 'apoyo.f1@gmail.com', fullName: 'Apoyo Factor 1',
    areaId: 'EXT', grants: [{ role: 'author', programId: ingId, reportId: rIng.id, sectionId: 'p871' }],
  }, founder.token);
  const author2 = h.rpcOk('siac43UserInvite', {
    requestId: 'sc-a2', email: 'autor.f2@gmail.com', fullName: 'Autor Factor 2',
    areaId: 'BIE', grants: [{ role: 'author', programId: ingId, reportId: rIng.id, sectionId: 'p959' }],
  }, founder.token);

  const revToken = h.loginDirect('rev.ing@gmail.com', 'sub-rev-ing').session;
  const appToken = h.loginDirect('app.ing@gmail.com', 'sub-app-ing').session;
  const leader1Token = h.loginDirect('lider.f1@gmail.com', 'sub-l1').session;
  const support1Token = h.loginDirect('apoyo.f1@gmail.com', 'sub-s1').session;
  const author2Token = h.loginDirect('autor.f2@gmail.com', 'sub-a2').session;

  const wfIng = h.rpcOk('workflowActivate', {
    reportId: rIng.id, reviewerId: revIng.principalId, operationId: uuid(801),
  }, coordIngToken);

  return {
    founder,
    ingId,
    psiId,
    rIng,
    rPsi,
    wfIng,
    coordIng: { ...coordIng, token: coordIngToken },
    coordPsi: { ...coordPsi, token: coordPsiToken },
    revIng: { ...revIng, token: revToken },
    appIng: { ...appIng, token: appToken },
    leader1: { ...leader1, token: leader1Token },
    support1: { ...support1, token: support1Token },
    author2: { ...author2, token: author2Token },
  };
}

test('1) Proyección determinista de todos los tipos de notificación, aislamiento estricto, 0 escrituras en SIAC_EVENTS_V4 y deduplicación', () => {
  // 2026-11-24T04:30:00Z es 2026-11-23 23:30 en America/Bogota (UTC-5)
  const h = createNotificationsHarness({ now: Date.parse('2026-11-24T04:30:00.000Z') });
  const sc = setupScenario(h);

  // Asignación: p871 vence hoy (2026-11-23 -> due_soon 0d), p959 vencida (2026-11-20 -> overdue -3d)
  const assignRes = h.rpcOk('siac43AssignMatrix', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: sc.wfIng.revision,
    operationId: uuid(802),
    assignments: [
      {
        sectionId: 'p871',
        matrixFactorId: 'F1',
        characteristicId: 'C1',
        aspectIds: ['ASP-01'],
        areaId: 'DIR',
        leaderId: sc.leader1.principalId,
        supportIds: [sc.support1.principalId],
        dueDate: '2026-11-23',
        priority: 'alta',
      },
      {
        sectionId: 'p959',
        matrixFactorId: 'F2',
        characteristicId: 'C3',
        aspectIds: ['ASP-53'],
        areaId: 'BIE',
        leaderId: sc.author2.principalId,
        supportIds: [],
        dueDate: '2026-11-20',
        priority: 'media',
      },
    ],
  }, sc.coordIng.token);

  // Enviar p871 a revisión y luego devolver + aprobar
  const save871 = h.rpcOk('saveContent', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: assignRes.revision,
    operationId: uuid(803),
    sectionId: 'p871',
    revision: 1,
    content: 'Contenido inicial de la característica 1 para validación.',
  }, sc.leader1.token);

  const sub871 = h.rpcOk('siac43SectionDecision', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: save871.revision,
    operationId: uuid(804),
    sectionId: 'p871',
    status: 'en_revision',
    observation: '',
  }, sc.leader1.token);

  // Verificar section_submitted para revisor y coordinación, pero NO para leader1/support1 ni coordPsi
  const revSubList = h.rpcOk('siac43NotificationsList', {}, sc.revIng.token);
  const coordSubList = h.rpcOk('siac43NotificationsList', {}, sc.coordIng.token);
  const l1SubList = h.rpcOk('siac43NotificationsList', {}, sc.leader1.token);
  const s1SubList = h.rpcOk('siac43NotificationsList', {}, sc.support1.token);
  const psiList = h.rpcOk('siac43NotificationsList', {}, sc.coordPsi.token);

  assert.ok(revSubList.notifications.some(n => n.type === 'section_submitted' && n.target.sectionId === 'p871'));
  assert.ok(coordSubList.notifications.some(n => n.type === 'section_submitted' && n.target.sectionId === 'p871'));
  assert.equal(l1SubList.notifications.some(n => n.type === 'section_submitted'), false);
  assert.equal(s1SubList.notifications.some(n => n.type === 'section_submitted'), false);
  assert.equal(psiList.notifications.length, 0, 'Otro programa no debe recibir fugas de notificaciones');

  // Revisor devuelve con observación -> section_returned para leader1, support1 y coord
  const ret871 = h.rpcOk('siac43SectionDecision', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: sub871.revision,
    operationId: uuid(805),
    sectionId: 'p871',
    status: 'requiere_ajustes',
    observation: 'Completar indicadores de coherencia.',
  }, sc.revIng.token);

  const l1Ret = h.rpcOk('siac43NotificationsList', {}, sc.leader1.token);
  const s1Ret = h.rpcOk('siac43NotificationsList', {}, sc.support1.token);
  const a2Ret = h.rpcOk('siac43NotificationsList', {}, sc.author2.token);
  assert.ok(l1Ret.notifications.some(n => n.type === 'section_returned' && n.target.sectionId === 'p871'));
  assert.ok(s1Ret.notifications.some(n => n.type === 'section_returned' && n.target.sectionId === 'p871'));
  assert.equal(a2Ret.notifications.some(n => n.type === 'section_returned'), false);

  // Reenviar y aprobar p871 -> section_approved y desaparecen alertas de deadline de p871
  const resub871 = h.rpcOk('siac43SectionDecision', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: ret871.revision,
    operationId: uuid(806),
    sectionId: 'p871',
    status: 'en_revision',
    observation: 'Indicadores completados.',
  }, sc.leader1.token);
  const app871 = h.rpcOk('siac43SectionDecision', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: resub871.revision,
    operationId: uuid(807),
    sectionId: 'p871',
    status: 'aprobado',
    observation: 'Aprobado.',
  }, sc.revIng.token);

  // Solicitud y decisión de prórroga en p959 -> deadline_request (founder) y deadline_decision (author2)
  const dlReq = h.rpcOk('siac42DeadlineRequest', {
    programId: sc.ingId,
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    sectionId: 'p959',
    operationId: uuid(808),
    expectedRevision: app871.revision,
    expectedAssignmentId: assignRes.assignmentIds?.p959 ?? undefined,
    expectedDueDate: '2026-11-20',
    newDueDate: '2026-12-01',
    justification: 'Requiere consolidación de datos de permanencia.',
  }, sc.author2.token);
  assert.ok(dlReq.requestId);

  const founderDlList = h.rpcOk('siac43NotificationsList', {}, sc.founder.token);
  assert.ok(founderDlList.notifications.some(n => n.type === 'deadline_request' && n.target.sectionId === 'p959'));
  assert.equal(a2Ret.notifications.some(n => n.type === 'deadline_request'), false);

  const dlDec = h.rpcOk('siac42DeadlineDecide', {
    programId: sc.ingId,
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    sectionId: 'p959',
    operationId: uuid(809),
    expectedRevision: dlReq.revision,
    expectedAssignmentId: dlReq.assignmentId,
    expectedDueDate: '2026-11-20',
    requestId: dlReq.requestId,
    decision: 'approve',
  }, sc.founder.token);
  assert.equal(dlDec.decision, 'approve');

  // Reasignar p959 vencida para probar también deadline_due_soon y deadline_overdue
  const assignDueSoon = h.rpcOk('siac43AssignMatrix', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: dlDec.revision,
    operationId: uuid(810),
    assignments: [
      {
        sectionId: 'p871-aspecto-1',
        matrixFactorId: 'F1',
        characteristicId: 'C1',
        aspectIds: ['ASP-01'],
        areaId: 'DIR',
        leaderId: sc.leader1.principalId,
        supportIds: [],
        dueDate: '2026-11-26', // +3 días -> deadline_due_soon
        priority: 'media',
      },
      {
        sectionId: 'p964',
        matrixFactorId: 'F2',
        characteristicId: 'C3',
        aspectIds: ['ASP-53'],
        areaId: 'BIE',
        leaderId: sc.author2.principalId,
        supportIds: [],
        dueDate: '2026-11-22', // -1 día -> deadline_overdue
        priority: 'alta',
      },
    ],
  }, sc.coordIng.token);
  assert.ok(assignDueSoon.revision);

  const l1BeforeSubmit = h.rpcOk('siac43NotificationsList', {}, sc.leader1.token);
  const a2BeforeSubmit = h.rpcOk('siac43NotificationsList', {}, sc.author2.token);
  assert.ok(l1BeforeSubmit.notifications.some(n => n.type === 'deadline_due_soon'));
  assert.ok(a2BeforeSubmit.notifications.some(n => n.type === 'deadline_overdue'));

  // Transición de informe (submit) -> report_transition para reviewer
  const submitReport = h.rpcOk('workflowTransition', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: assignDueSoon.revision,
    operationId: uuid(811),
    transition: 'submit',
  }, sc.coordIng.token);
  assert.ok(submitReport.editionId);

  // Transferencia de propiedad -> owner_transfer_proposed solo al destinatario, luego accepted -> owner_transfer_resolved
  const propTransfer = h.rpcOk('siac43OwnerTransferPropose', {
    requestId: 'tr-prop-1',
    toPrincipalId: sc.coordIng.principalId,
    priorAdminMode: 'keep_admin',
  }, sc.founder.token);
  assert.ok(propTransfer);

  const coordTransferList = h.rpcOk('siac43NotificationsList', {}, sc.coordIng.token);
  const a2TransferList = h.rpcOk('siac43NotificationsList', {}, sc.author2.token);
  assert.ok(coordTransferList.notifications.some(n => n.type === 'owner_transfer_proposed'));
  assert.equal(a2TransferList.notifications.some(n => n.type === 'owner_transfer_proposed'), false,
    'owner_transfer_proposed solo debe llegar al destinatario');

  h.rpcOk('siac43OwnerTransferAccept', { requestId: 'tr-acc-1', confirmTransfer: true }, sc.coordIng.token);
  const founderTokenAfterTransfer = h.loginDirect(h.founder, 'sub-founder-1').session;
  const coordTokenAfterTransfer = h.loginDirect('coord.ing@gmail.com', 'sub-coord-ing').session;

  // Verificar todos los tipos de notificación en sus destinatarios correspondientes + esquema + deduplicación
  const eventsTabBefore = h.state.sheets.find(s => s.properties.title === 'SIAC_EVENTS_V4').data[0].rowData.length;
  const l1Final = h.rpcOk('siac43NotificationsList', {}, sc.leader1.token);
  const a2Final = h.rpcOk('siac43NotificationsList', {}, sc.author2.token);
  const revFinal = h.rpcOk('siac43NotificationsList', {}, sc.revIng.token);
  const founderFinal = h.rpcOk('siac43NotificationsList', {}, founderTokenAfterTransfer);
  const coordFinal = h.rpcOk('siac43NotificationsList', {}, coordTokenAfterTransfer);
  const wsL1 = h.rpcOk('siac43MyWorkspace', {}, sc.leader1.token);
  const eventsTabAfter = h.state.sheets.find(s => s.properties.title === 'SIAC_EVENTS_V4').data[0].rowData.length;

  assert.equal(eventsTabAfter, eventsTabBefore, 'Consultar notificaciones no debe escribir en SIAC_EVENTS_V4');
  assert.deepEqual(wsL1.notifications, l1Final.notifications);
  assert.equal(wsL1.unreadCount, l1Final.unreadCount);

  assert.ok(l1Final.notifications.some(n => n.type === 'assignment'));
  assert.ok(l1Final.notifications.some(n => n.type === 'section_approved'));
  assert.ok(a2Final.notifications.some(n => n.type === 'deadline_decision'));
  const repTransNotice = revFinal.notifications.find(n => n.type === 'report_transition');
  assert.ok(repTransNotice);
  assert.match(repTransNotice.title, /enviado a revisión/i);
  assert.doesNotMatch(repTransNotice.title, /\b(submit|validate|return|approve|consolidate)\b/i);
  assert.ok(founderFinal.notifications.some(n => n.type === 'owner_transfer_resolved'));
  assert.ok(coordFinal.notifications.some(n => n.type === 'owner_transfer_resolved'));

  for (const list of [l1Final, a2Final, revFinal, founderFinal, coordFinal]) {
    const keys = list.notifications.map(n => n.dedupeKey);
    assert.equal(new Set(keys).size, keys.length, 'dedupeKey debe ser único por lista');
    for (const n of list.notifications) {
      assert.equal(typeof n.dedupeKey, 'string');
      assert.equal(typeof n.type, 'string');
      assert.equal(typeof n.severity, 'string');
      assert.equal(typeof n.title, 'string');
      assert.equal(typeof n.summary, 'string');
      assert.equal(typeof n.createdAt, 'string');
      assert.equal(typeof n.read, 'boolean');
      assert.ok(n.target && typeof n.target.tab === 'string');
    }
  }
});

test('2) Persistencia SIAC_NOTIFY_STATE HMAC-sellada: siac43NotifyAck, siac43NotifyMarkAll, 0 developerMetadata, degradación sin pestaña y fail-closed ante manipulación', () => {
  const h = createNotificationsHarness({ now: Date.parse('2026-11-23T15:00:00.000Z') });
  const sc = setupScenario(h);

  // Simular libro SIAC 4.2 donde aún no existe SIAC_NOTIFY_STATE
  assert.equal(h.state.sheets.some(s => s.properties.title === 'SIAC_NOTIFY_STATE'), false);
  const assignRes = h.rpcOk('siac43AssignMatrix', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: sc.wfIng.revision,
    operationId: uuid(820),
    assignments: [
      {
        sectionId: 'p871',
        matrixFactorId: 'F1',
        characteristicId: 'C1',
        aspectIds: ['ASP-01'],
        areaId: 'DIR',
        leaderId: sc.leader1.principalId,
        supportIds: [sc.support1.principalId],
        dueDate: '2026-11-25',
        priority: 'alta',
      },
    ],
  }, sc.coordIng.token);
  assert.ok(assignRes.revision);

  const beforeAck = h.rpcOk('siac43NotificationsList', {}, sc.leader1.token);
  assert.ok(beforeAck.unreadCount >= 2); // assignment + deadline_due_soon
  assert.equal(beforeAck.notifications.every(n => n.read === false), true);

  const metadataBefore = h.state.metadata.length;
  const firstKey = beforeAck.notifications[0].dedupeKey;
  const ack1 = h.rpcOk('siac43NotifyAck', { dedupeKey: firstKey }, sc.leader1.token);
  assert.equal(ack1.unreadCount, beforeAck.unreadCount - 1);

  // Idempotencia de ack
  const ack1Replay = h.rpcOk('siac43NotifyAck', { dedupeKey: firstKey }, sc.leader1.token);
  assert.equal(ack1Replay.unreadCount, ack1.unreadCount);

  // Verificar pestaña SIAC_NOTIFY_STATE (251x2) y 0 developerMetadata adicionales
  const notifySheet = h.state.sheets.find(s => s.properties.title === 'SIAC_NOTIFY_STATE');
  assert.ok(notifySheet, 'Debe crear la pestaña SIAC_NOTIFY_STATE al persistir ack');
  assert.equal(notifySheet.properties.gridProperties.rowCount, 251);
  assert.equal(notifySheet.properties.gridProperties.columnCount, 2);
  assert.equal(h.state.metadata.length, metadataBefore, 'SIAC_NOTIFY_STATE debe usar 0 developerMetadata');

  // Aislamiento entre usuarios en SIAC_NOTIFY_STATE: support1 sigue viendo todas no leídas
  const s1List = h.rpcOk('siac43NotificationsList', {}, sc.support1.token);
  assert.equal(s1List.notifications.every(n => n.read === false), true);

  // MarkAll vacía readKeys y actualiza watermarkAt
  const markAll = h.rpcOk('siac43NotifyMarkAll', { watermarkAt: new Date(h.state.now).toISOString() }, sc.leader1.token);
  assert.equal(markAll.unreadCount, 0);
  const afterMarkAll = h.rpcOk('siac43NotificationsList', {}, sc.leader1.token);
  assert.equal(afterMarkAll.unreadCount, 0);
  assert.equal(afterMarkAll.notifications.every(n => n.read === true), true);

  // Acotar readKeys a últimas 48 claves tras watermarkAt
  for (let i = 1; i <= 52; i++) {
    h.rpcOk('siac43NotifyAck', { dedupeKey: `extra-ack-key-${i}` }, sc.leader1.token);
  }
  const rowAfter52 = notifySheet.data[0].rowData.find(r => r?.values?.[0]?.userEnteredValue?.stringValue === sc.leader1.principalId);
  const parsedAfter52 = JSON.parse(rowAfter52.values[1].userEnteredValue.stringValue);
  assert.equal(parsedAfter52.state.readKeys.length, 48);
  assert.equal(parsedAfter52.state.readKeys[0], 'extra-ack-key-5');
  assert.equal(parsedAfter52.state.readKeys[47], 'extra-ack-key-52');

  // Manipulación HMAC en SIAC_NOTIFY_STATE falla cerrado
  const row = notifySheet.data[0].rowData.find(r => r?.values?.[0]?.userEnteredValue?.stringValue === sc.leader1.principalId);
  assert.ok(row);
  const sealed = JSON.parse(row.values[1].userEnteredValue.stringValue);
  sealed.tag = 'Z'.repeat(43);
  row.values[1].userEnteredValue.stringValue = JSON.stringify(sealed);

  assert.equal(h.rpc('siac43NotificationsList', {}, sc.leader1.token).ok, false, 'Tamper HMAC debe fallar cerrado');
  assert.equal(h.rpc('siac43NotifyAck', { dedupeKey: firstKey }, sc.leader1.token).ok, false);
  assert.equal(h.rpc('siac43MyWorkspace', {}, sc.leader1.token).ok, false);
});

test('4.4: el bundle reutiliza el cálculo de conciliación del modelo', t => {
  const h = createNotificationsHarness();
  const sc = setupScenario(h);
  const original = h.ctx.siac43ComputeModelReconciliation_;
  let calls = 0;
  h.ctx.siac43ComputeModelReconciliation_ = (...args) => {
    calls++;
    return original(...args);
  };
  const ws = h.rpcOk('siac43MyWorkspace', { includeBundle: true }, sc.founder.token);
  t.diagnostic(`Cálculos por carga administrativa: ${calls}`);
  assert.equal(ws.pendingReconciliationCount, ws.bundle.model.pendingReconciliation.count);
  assert.equal(calls, 1);
});

test('4.4: la plantilla de correo escapa campos y no enlaza destinos ajenos', () => {
  const h = createNotificationsHarness();
  const out = [];
  const runtime = uri => ({ mail: {
    enabled: () => true, remainingQuota: () => 1, redirectUri: uri,
    send: msg => { out.push(msg); return true; },
  } });
  const notice = {
    dedupeKey: 'template-44',
    toEmail: 'prueba.notificacion@gmail.com',
    recipientName: 'Autora <b>UCC</b>',
    programName: 'Programa & especial',
    reportTitle: 'Revisión',
    activity: 'Factor <1>',
    responsible: 'Autora de prueba',
    dueDate: '2026-12-03',
    type: 'assignment',
  };
  h.ctx.siac43DispatchMailNotices_(runtime(h.redirectUri), [notice]);
  assert.match(out[0]?.htmlBody || '', /Autora &lt;b&gt;UCC&lt;\/b&gt;/);
  assert.match(out[0].htmlBody, /Programa &amp; especial/);
  assert.match(out[0].htmlBody, /Factor &lt;1&gt;/);
  assert.match(out[0].htmlBody, /Responsable: Autora de prueba/);
  assert.match(out[0].htmlBody, /2026-12-03/);
  assert.ok(out[0].htmlBody.includes(`href="${h.redirectUri}"`));
  h.ctx.siac43DispatchMailNotices_(runtime('https://malicioso.example.test/'), [{
    ...notice, dedupeKey: 'unsafe-link-44',
  }]);
  assert.doesNotMatch(JSON.stringify(out[1]), /malicioso/);
});

test('4.4: el registro envía una sola invitación sin códigos ni cambios de permisos', () => {
  const h = createNotificationsHarness({ mailEnabled: true });
  const founder = h.bootstrapFounder();
  const input = { requestId: 'invite-mail-44', email: 'persona.notificada@gmail.com', fullName: 'Persona de prueba' };
  const first = h.rpcOk('siac43UserInvite', input, founder.token);
  const replay = h.rpcOk('siac43UserInvite', input, founder.token);
  assert.equal(replay.principalId, first.principalId);
  const sent = h.state.sentEmails.filter(mail => mail.to === input.email);
  assert.equal(sent.length, 1);
  assert.match(sent[0].htmlBody, /Persona de prueba/);
  assert.doesNotMatch(JSON.stringify(sent), /admissionCode|principalId|@actors\.siac\.invalid/);
});

test('4.4: el paquete puede solicitar permiso de MailApp sin cambiar el alcance por defecto', () => {
  const { buildPackage } = require(STAGE43_SCRIPT);
  const manifest = options => JSON.parse(buildPackage(options).find(file => file.name === 'appsscript.json').bytes);
  const mailScope = 'https://www.googleapis.com/auth/script.send_mail';
  assert.equal(manifest().oauthScopes.includes(mailScope), false);
  assert.equal(manifest({ withMail: true }).oauthScopes.filter(scope => scope === mailScope).length, 1);
});

test('4.4: un aviso sin cuota se conserva sin caché y se entrega una sola vez al recuperar cuota', () => {
  const h = createNotificationsHarness({ mailEnabled: true, mailQuota: 0 });
  h.bootstrapFounder();
  const notice = {
    dedupeKey: 'durable-quota-44',
    toEmail: h.founder,
    type: 'assignment',
    reportTitle: 'Informe general',
    observation: 'Contenido confidencial no incluir',
  };
  const dispatch = notices => h.ctx.siac43DispatchMailNotices_(h.ctx.siacGmailRuntime_(), notices);
  dispatch([notice]);
  assert.equal(h.state.mailAttempts, 0);
  h.cacheMap.clear();
  h.state.mailQuota = 10;
  dispatch([]);
  assert.equal(h.state.sentEmails.length, 1, 'la falta de cuota no debe perder el aviso');
  assert.equal(h.state.sentEmails[0].to, h.founder);
  assert.match(h.state.sentEmails[0].htmlBody, /Informe general/);
  assert.doesNotMatch(JSON.stringify(h.state.sentEmails[0]), /Contenido confidencial/);
  h.cacheMap.clear();
  dispatch([notice]);
  assert.equal(h.state.sentEmails.length, 1, 'la deduplicación no depende de caché');
});

test('4.4: el error de envío no pierde el aviso pero agota dos reintentos con espera', () => {
  const h = createNotificationsHarness({ mailEnabled: true });
  h.bootstrapFounder();
  h.state.mailFailures = 4;
  const notice = { dedupeKey: 'durable-retry-44', toEmail: h.founder, type: 'assignment' };
  const dispatch = notices => h.ctx.siac43DispatchMailNotices_(h.ctx.siacGmailRuntime_(), notices);
  dispatch([notice]);
  assert.equal(h.state.mailAttempts, 1);
  dispatch([]);
  assert.equal(h.state.mailAttempts, 1);
  for (let i = 0; i < 4; i++) {
    h.advanceClock(10 * 60 * 1000);
    dispatch([]);
  }
  assert.equal(h.state.mailAttempts, 3, 'un intento inicial y como máximo dos reintentos');
  dispatch([notice]);
  assert.equal(h.state.mailAttempts, 3, 'la notificación agotada tampoco se reenvía');
});

test('3) Mail gateway: 0 envíos con MAIL_ENABLED=false por defecto; con MAIL_ENABLED=true respeta cuota, deduplica y no filtra secretos/contenido', () => {
  // a) Deshabilitado por defecto
  const hOff = createNotificationsHarness();
  const scOff = setupScenario(hOff);
  hOff.rpcOk('siac43AssignMatrix', {
    reportId: scOff.rIng.id,
    editionId: scOff.wfIng.editionId,
    expectedRevision: scOff.wfIng.revision,
    operationId: uuid(830),
    assignments: [{
      sectionId: 'p871',
      matrixFactorId: 'F1',
      characteristicId: 'C1',
      aspectIds: ['ASP-01'],
      areaId: 'DIR',
      leaderId: scOff.leader1.principalId,
      supportIds: [],
      dueDate: '2026-11-28',
      priority: 'alta',
    }],
  }, scOff.coordIng.token);
  assert.equal(hOff.state.sentEmails.length, 0, 'Con MAIL_ENABLED=false no debe enviar correos');

  // b) Habilitado en doble de prueba
  const hOn = createNotificationsHarness({ mailEnabled: true, mailQuota: 20 });
  const scOn = setupScenario(hOn);
  const beforeAssignEmails = hOn.state.sentEmails.length;
  const resAssign = hOn.rpcOk('siac43AssignMatrix', {
    reportId: scOn.rIng.id,
    editionId: scOn.wfIng.editionId,
    expectedRevision: scOn.wfIng.revision,
    operationId: uuid(831),
    assignments: [{
      sectionId: 'p871',
      matrixFactorId: 'F1',
      characteristicId: 'C1',
      aspectIds: ['ASP-01'],
      areaId: 'DIR',
      leaderId: scOn.leader1.principalId,
      supportIds: [],
      dueDate: '2026-11-28',
      priority: 'alta',
    }],
  }, scOn.coordIng.token);
  assert.ok(hOn.state.sentEmails.length > beforeAssignEmails, 'Con MAIL_ENABLED=true debe despachar aviso');

  // Enviar contenido sensible y observación confidencial para verificar neutralidad del correo
  const secretPhrase = 'TEXTO_CONFIDENCIAL_SECCION_NO_FILTRAR';
  const obsPhrase = 'OBSERVACION_PRIVADA_NO_FILTRAR';
  const saveRes = hOn.rpcOk('saveContent', {
    reportId: scOn.rIng.id,
    editionId: scOn.wfIng.editionId,
    expectedRevision: resAssign.revision,
    operationId: uuid(832),
    sectionId: 'p871',
    revision: 1,
    content: secretPhrase,
  }, scOn.leader1.token);
  const subRes = hOn.rpcOk('siac43SectionDecision', {
    reportId: scOn.rIng.id,
    editionId: scOn.wfIng.editionId,
    expectedRevision: saveRes.revision,
    operationId: uuid(833),
    sectionId: 'p871',
    status: 'en_revision',
    observation: '',
  }, scOn.leader1.token);
  hOn.rpcOk('siac43SectionDecision', {
    reportId: scOn.rIng.id,
    editionId: scOn.wfIng.editionId,
    expectedRevision: subRes.revision,
    operationId: uuid(834),
    sectionId: 'p871',
    status: 'requiere_ajustes',
    observation: obsPhrase,
  }, scOn.revIng.token);

  for (const mail of hOn.state.sentEmails) {
    const serialized = JSON.stringify(mail);
    assert.doesNotMatch(serialized, new RegExp(`${secretPhrase}|${obsPhrase}|@actors\\.siac\\.invalid`));
    assert.equal(serialized.includes(scOn.rIng.id), false, 'Correo no debe incluir ID interno de informe');
    assert.equal(serialized.includes(scOn.leader1.principalId), false, 'Correo no debe incluir principalId');
    assert.ok(serialized.includes(hOn.redirectUri), 'Correo debe incluir URL de acceso /exec');
  }

  // Deduplicación por dedupeKey y respeto de cuota (quota=0 -> no falla el RPC, 0 envíos nuevos)
  const countBeforeDup = hOn.state.sentEmails.length;
  hOn.ctx.siac43DispatchMailNotices_?.(
    hOn.ctx.siacGmailRuntime_(),
    [{
      dedupeKey: 'dup-mail-test-key',
      toEmail: 'lider.f1@gmail.com',
      type: 'assignment',
      programName: 'Ingeniería de Sistemas',
      reportTitle: 'Autoevaluación Ingeniería 2026',
      dueDate: '2026-11-28',
    }]
  );
  hOn.ctx.siac43DispatchMailNotices_?.(
    hOn.ctx.siacGmailRuntime_(),
    [{
      dedupeKey: 'dup-mail-test-key',
      toEmail: 'lider.f1@gmail.com',
      type: 'assignment',
      programName: 'Ingeniería de Sistemas',
      reportTitle: 'Autoevaluación Ingeniería 2026',
      dueDate: '2026-11-28',
    }]
  );
  assert.equal(hOn.state.sentEmails.length, countBeforeDup + 1, 'dedupeKey repetido en 24h no debe enviar segundo correo');

  hOn.state.mailQuota = 0;
  hOn.ctx.siac43DispatchMailNotices_?.(
    hOn.ctx.siacGmailRuntime_(),
    [{
      dedupeKey: 'quota-zero-test-key',
      toEmail: 'lider.f1@gmail.com',
      type: 'assignment',
      programName: 'Ingeniería de Sistemas',
      reportTitle: 'Autoevaluación Ingeniería 2026',
      dueDate: '2026-11-28',
    }]
  );
  assert.equal(hOn.state.sentEmails.length, countBeforeDup + 1, 'Sin cuota diaria no debe intentar sendEmail');
});

test('Programas: designar a un aprobador no envía correo retroactivo; una solicitud nueva sí avisa', () => {
  const h = createNotificationsHarness({ mailEnabled: true });
  const founder = h.bootstrapFounder();
  const email = 'planeacion.notificaciones@gmail.com';
  const { principalId } = h.rpcOk('siac43UserInvite', {
    requestId: 'program-approver-mail',
    email,
    fullName: 'Planeación Notificaciones',
    areaId: 'PLA',
    grants: [{ role: 'admin' }],
  }, founder.token);
  const { session } = h.loginDirect(email, 'sub-program-approver-mail');
  const pending = {
    operationId: uuid(9901), kind: 'create', name: 'Maestría en Cartografía',
    levelId: 'posgrado', facultyId: 'fac-ing',
  };
  const before = h.state.sentEmails.length;
  const { requestId } = h.rpcOk('siac43ProgramRequestCreate', pending, founder.token);
  h.advanceClock(1000);
  h.rpcOk('siac43NotifyMarkAll', {}, session);
  h.advanceClock(1000);
  h.rpcOk('siac43ProgramApproversSet', {
    operationId: uuid(9902), principalIds: [principalId],
  }, founder.token);
  const { notifications } = h.rpcOk('siac43NotificationsList', {}, session);
  assert.equal(notifications.find(n => n.type === 'program_request_pending' && n.target.requestId === requestId).read, false);
  assert.equal(h.rpcOk('siac43ProgramRequestCreate', pending, founder.token).replayed, true);
  assert.equal(h.state.sentEmails.length, before, 'ni la designación ni el replay generan correo retroactivo');

  h.rpcOk('siac43ProgramRequestCreate', {
    ...pending, operationId: uuid(9903), name: 'Especialización en Hidrología',
  }, founder.token);
  const sent = h.state.sentEmails.slice(before);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, email);
  assert.match(sent[0].subject, /Solicitud de programa pendiente de autorización — Especialización en Hidrología/);
});

test('4) Tareas avanzadas (leaderId, supportIds, priority, createdAt, history), % por programa y Factor vía parentId, y deadlinesSummary America/Bogota', () => {
  // 2026-11-24T04:00:00Z = 2026-11-23 23:00 America/Bogota
  const h = createNotificationsHarness({ now: Date.parse('2026-11-24T04:00:00.000Z') });
  const sc = setupScenario(h);

  // Rechazos: leaderId dentro de supportIds, reviewerEmail como leaderId, ámbito incompatible (coordPsi)
  assert.equal(h.rpc('siac43AssignMatrix', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: sc.wfIng.revision,
    operationId: uuid(840),
    assignments: [{
      sectionId: 'p871',
      matrixFactorId: 'F1',
      characteristicId: 'C1',
      aspectIds: ['ASP-01'],
      areaId: 'DIR',
      leaderId: sc.leader1.principalId,
      supportIds: [sc.leader1.principalId],
      dueDate: '2026-11-26',
      priority: 'alta',
    }],
  }, sc.coordIng.token).ok, false, 'supportIds debe ser disjunto de leaderId');

  assert.equal(h.rpc('siac43AssignMatrix', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: sc.wfIng.revision,
    operationId: uuid(841),
    assignments: [{
      sectionId: 'p871',
      matrixFactorId: 'F1',
      characteristicId: 'C1',
      aspectIds: ['ASP-01'],
      areaId: 'SAC',
      leaderId: sc.revIng.principalId,
      supportIds: [],
      dueDate: '2026-11-26',
      priority: 'media',
    }],
  }, sc.coordIng.token).ok, false, 'leaderId no puede coincidir con reviewerEmail');

  assert.equal(h.rpc('siac43AssignMatrix', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: sc.wfIng.revision,
    operationId: uuid(842),
    assignments: [{
      sectionId: 'p871',
      matrixFactorId: 'F1',
      characteristicId: 'C1',
      aspectIds: ['ASP-01'],
      areaId: 'D PSI',
      leaderId: sc.coordPsi.principalId,
      supportIds: [],
      dueDate: '2026-11-26',
      priority: 'baja',
    }],
  }, sc.coordIng.token).ok, false, 'Usuario sin ámbito compatible en programa/sección debe rechazarse');

  // Asignación válida en p868, p871 (upcoming +3d), p871-aspecto-1 (on_track +12d), y p959 (overdue -1d)
  const a1 = h.rpcOk('siac43AssignMatrix', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: sc.wfIng.revision,
    operationId: uuid(843),
    assignments: [
      {
        sectionId: 'p868',
        matrixFactorId: 'F1',
        characteristicId: 'C1',
        aspectIds: ['ASP-01'],
        areaId: 'DIR',
        leaderId: sc.leader1.principalId,
        supportIds: [sc.support1.principalId],
        dueDate: '2026-11-26',
        priority: 'alta',
      },
      {
        sectionId: 'p871-aspecto-1',
        matrixFactorId: 'F1',
        characteristicId: 'C1',
        aspectIds: ['ASP-01'],
        areaId: 'EXT',
        leaderId: sc.support1.principalId,
        supportIds: [],
        dueDate: '2026-12-05',
        priority: 'baja',
      },
      {
        sectionId: 'p959',
        matrixFactorId: 'F2',
        characteristicId: 'C3',
        aspectIds: ['ASP-53'],
        areaId: 'BIE',
        leaderId: sc.author2.principalId,
        supportIds: [],
        dueDate: '2026-11-22',
        priority: 'alta',
      },
    ],
  }, sc.coordIng.token);

  // Reasignar p868 preservando createdAt original y agregando nueva entrada al history
  h.advanceClock(60000);
  const a2 = h.rpcOk('siac43AssignMatrix', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: a1.revision,
    operationId: uuid(844),
    assignments: [{
      sectionId: 'p868',
      matrixFactorId: 'F1',
      characteristicId: 'C1',
      aspectIds: ['ASP-01', 'ASP-02'],
      areaId: 'DIR',
      leaderId: sc.leader1.principalId,
      supportIds: [sc.support1.principalId],
      dueDate: '2026-11-27',
      priority: 'media',
    }],
  }, sc.coordIng.token);

  // Avanzar p868 -> aprobado (1.0) y p871-aspecto-1 -> en_elaboracion (0.4) con comentario de devolución previo
  const evLink = h.rpcOk('evidenceLink', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: a2.revision,
    operationId: uuid(845),
    sectionIds: ['p868'],
    title: 'Acuerdo PEP',
    url: 'https://www.ucc.edu.co/pep-ing',
    metadata: { code: 'EV-01' },
  }, sc.leader1.token);

  const save868 = h.rpcOk('saveContent', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: evLink.revision,
    operationId: uuid(846),
    sectionId: 'p868',
    revision: 2,
    content: 'Factor 1 consolidado.',
  }, sc.leader1.token);

  const sub868 = h.rpcOk('siac43SectionDecision', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: save868.revision,
    operationId: uuid(847),
    sectionId: 'p868',
    status: 'en_revision',
    observation: '',
  }, sc.leader1.token);

  const app868 = h.rpcOk('siac43SectionDecision', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: sub868.revision,
    operationId: uuid(848),
    sectionId: 'p868',
    status: 'aprobado',
    observation: 'Aprobado sin observaciones.',
  }, sc.revIng.token);

  const saveAsp = h.rpcOk('saveContent', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: app868.revision,
    operationId: uuid(849),
    sectionId: 'p871-aspecto-1',
    revision: 1,
    content: 'Avance del aspecto 1.',
  }, sc.support1.token);
  assert.ok(saveAsp.revision);

  const wsL1 = h.rpcOk('siac43MyWorkspace', {}, sc.leader1.token);
  const wsS1 = h.rpcOk('siac43MyWorkspace', {}, sc.support1.token);
  const wsA2 = h.rpcOk('siac43MyWorkspace', {}, sc.author2.token);
  const wsCoord = h.rpcOk('siac43MyWorkspace', {}, sc.coordIng.token);
  const wsCoordPsi = h.rpcOk('siac43MyWorkspace', {}, sc.coordPsi.token);

  // Tareas enriquecidas
  const task868 = wsL1.myTasks.find(t => t.sectionId === 'p868');
  assert.ok(task868);
  assert.equal(task868.priority, 'media');
  assert.equal(task868.daysRemaining, 4); // 2026-11-27 vs 2026-11-23 Bogota
  assert.equal(task868.dueState, 'on_track'); // ya está aprobado or within 0..7? Wait: 2026-11-27 - 2026-11-23 = 4 days, if aprobado -> on_track/none; check below on pending task!
  assert.ok(task868.createdAt);
  assert.equal(task868.leaderName, 'Líder Factor 1');
  assert.deepEqual(task868.supportNames, ['Apoyo Factor 1']);
  assert.equal(task868.assignmentHistory.length, 2);
  assert.ok(Array.isArray(task868.comments));
  assert.ok(task868.comments.some(c => /Aprobado sin observaciones/.test(c.observation || c.text || '')));

  const taskAsp = wsS1.myTasks.find(t => t.sectionId === 'p871-aspecto-1');
  assert.equal(taskAsp.priority, 'baja');
  assert.equal(taskAsp.daysRemaining, 12);
  assert.equal(taskAsp.dueState, 'on_track');

  const task959 = wsA2.myTasks.find(t => t.sectionId === 'p959');
  assert.equal(task959.daysRemaining, -1);
  assert.equal(task959.dueState, 'overdue');

  // Progress % por programa y factorBreakdown (agregando descendientes vía parentId)
  const ingSummary = wsCoord.summary.programs.find(p => p.programId === sc.ingId);
  assert.ok(ingSummary);
  assert.equal(typeof ingSummary.approvedPct, 'number');
  assert.equal(typeof ingSummary.progressPct, 'number');
  assert.ok(Array.isArray(ingSummary.factorBreakdown) && ingSummary.factorBreakdown.length === 12);

  const f1 = ingSummary.factorBreakdown.find(f => f.sectionId === 'p868');
  assert.ok(f1, 'Debe incluir Factor 1 (p868)');
  assert.ok(f1.totalSections >= 6, 'Factor 1 debe agregar todos sus nodos descendientes vía parentId');
  assert.equal(f1.totalSections, Object.values(f1.counts).reduce((a, b) => a + b, 0));
  assert.equal(f1.counts.aprobado, 1);
  assert.equal(f1.counts.en_elaboracion, 1);
  assert.equal(f1.evidenceCount, 1);
  const expectedProgress = Math.round(((1 * 1 + 1 * 0.4) / f1.totalSections) * 100);
  const expectedApproved = Math.round((1 / f1.totalSections) * 100);
  assert.equal(f1.progressPct, expectedProgress);
  assert.equal(f1.approvedPct, expectedApproved);

  // deadlinesSummary en zona America/Bogota estrictamente filtrado al alcance
  assert.equal(wsA2.deadlinesSummary.today, '2026-11-23');
  assert.equal(wsA2.deadlinesSummary.overdueCount, 1);
  assert.equal(wsA2.deadlinesSummary.overdueItems[0].sectionId, 'p959');
  assert.equal(wsCoordPsi.deadlinesSummary.overdueCount, 0, 'Otro programa no debe ver vencimientos de Ingeniería');
});

test('5) Paquete SIAC 4.3 completo pasa assertGasCompatibility con 0 issues y Siac43Domain.gs usa sufijo _', () => {
  const { buildPackage } = require(STAGE43_SCRIPT);
  const files = buildPackage();
  const res = scanGasCompatibility(files);
  assert.equal(res.ok, true, res.issues.map(i => `${i.file}:${i.line}:${i.column} [${i.kind}] ${i.message}`).join('\n'));
  assert.doesNotThrow(() => assertGasCompatibility(files));

  const domainCode = readFileSync(DOMAIN43_FILE, 'utf8');
  assert.doesNotMatch(domainCode, /\?\?=|\|\|=|&&=/);
  const topLevelDecls = [...domainCode.matchAll(/^(?:function|const|let|var)\s+([A-Za-z_$][\w$]*)/gm)].map(m => m[1]);
  assert.ok(topLevelDecls.length > 0);
  for (const name of topLevelDecls) {
    assert.ok(name.endsWith('_'), `Identificador global sin sufijo _ en Siac43Domain.gs: ${name}`);
  }
});

test('6) Retiro de grant en informe (usuario activo en otro programa) suprime notificaciones y correos de section_returned / section_approved', () => {
  const h = createNotificationsHarness({
    mailEnabled: true,
    mailQuota: 50,
    now: Date.parse('2026-11-23T15:00:00.000Z'),
  });
  const sc = setupScenario(h);

  const assignRes = h.rpcOk('siac43AssignMatrix', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: sc.wfIng.revision,
    operationId: uuid(860),
    assignments: [{
      sectionId: 'p871',
      matrixFactorId: 'F1',
      characteristicId: 'C1',
      aspectIds: ['ASP-01'],
      areaId: 'DIR',
      leaderId: sc.leader1.principalId,
      supportIds: [sc.support1.principalId],
      dueDate: '2026-11-28',
      priority: 'alta',
    }],
  }, sc.coordIng.token);

  const saveRes = h.rpcOk('saveContent', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: assignRes.revision,
    operationId: uuid(861),
    sectionId: 'p871',
    revision: 1,
    content: 'Borrador de p871 para revisión.',
  }, sc.leader1.token);

  const subRes1 = h.rpcOk('siac43SectionDecision', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: saveRes.revision,
    operationId: uuid(862),
    sectionId: 'p871',
    status: 'en_revision',
    observation: '',
  }, sc.leader1.token);

  const retRes = h.rpcOk('siac43SectionDecision', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: subRes1.revision,
    operationId: uuid(863),
    sectionId: 'p871',
    status: 'requiere_ajustes',
    observation: 'Ajuste inicial.',
  }, sc.revIng.token);

  assert.ok(h.rpcOk('siac43NotificationsList', {}, sc.leader1.token).notifications.some(
    n => n.type === 'section_returned' && n.target.sectionId === 'p871'
  ));

  // Reenviar p871 a revisión antes de retirar el grant del líder sobre rIng
  const subRes2 = h.rpcOk('siac43SectionDecision', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: retRes.revision,
    operationId: uuid(864),
    sectionId: 'p871',
    status: 'en_revision',
    observation: '',
  }, sc.leader1.token);

  // Retirar grant en rIng y trasladar al usuario como lector en otro programa (psiId)
  h.rpcOk('siac43UserUpdate', {
    requestId: 'revoke-ring-keep-psi',
    principalId: sc.leader1.principalId,
    fullName: 'Líder Factor 1',
    areaId: 'DIR',
    grants: [{ role: 'reader', programId: sc.psiId }],
  }, sc.founder.token);

  const leaderPsiToken = h.loginDirect('lider.f1@gmail.com', 'sub-l1').session;
  const emailsBeforeApprove = h.state.sentEmails.length;

  h.rpcOk('siac43SectionDecision', {
    reportId: sc.rIng.id,
    editionId: sc.wfIng.editionId,
    expectedRevision: subRes2.revision,
    operationId: uuid(865),
    sectionId: 'p871',
    status: 'aprobado',
    observation: 'Aprobado tras retiro de permiso.',
  }, sc.revIng.token);

  const emailsAfterApprove = h.state.sentEmails.slice(emailsBeforeApprove);
  assert.equal(
    emailsAfterApprove.some(m => m.to === 'lider.f1@gmail.com'),
    false,
    'Usuario sin grant vigente en el informe no debe recibir correo de aprobación'
  );
  assert.ok(
    emailsAfterApprove.some(m => m.to === 'apoyo.f1@gmail.com'),
    'Co-responsable con grant vigente sí debe recibir correo de aprobación'
  );

  const leaderNoticesAfter = h.rpcOk('siac43NotificationsList', {}, leaderPsiToken);
  assert.equal(
    leaderNoticesAfter.notifications.some(n => n.target?.reportId === sc.rIng.id),
    false,
    'Usuario sin grant vigente en rIng no debe ver notificaciones históricas ni nuevas de esa sección'
  );
});
