'use strict';

const { createHash, createHmac, generateKeyPairSync, randomUUID, sign } = require('node:crypto');
const http = require('node:http');
const { URL } = require('node:url');
const vm = require('node:vm');

const { buildPackage } = require('./stage-siac43-gmail.cjs');
const { zipStore } = require('./export-local-zip.cjs');

const HOST = '127.0.0.1';
const plain = value => JSON.parse(JSON.stringify(value));
const encodeB64Url = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
const digest = input => createHash('sha256').update(input).digest('base64url');

function createGasDemoRuntime(options = {}) {
  const pkg = buildPackage(options.buildOptions);
  const byName = new Map(pkg.map(f => [f.name, f.bytes.toString('utf8')]));

  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'siac43-local-kid', alg: 'RS256', use: 'sig' };
  const jwks = { keys: [jwk] };
  const jwtHeader = { alg: 'RS256', kid: jwk.kid, typ: 'JWT' };
  const makeIdToken = claims => {
    const input = `${encodeB64Url(jwtHeader)}.${encodeB64Url(claims)}`;
    return `${input}.${sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
  };

  const ownerEmail = 'custodio.local@gmail.com';
  const clientId = 'siac43-local-demo.apps.googleusercontent.com';
  const clientSecret = 'siac43-local-demo-secret';
  const redirectUri = 'https://script.google.com/macros/s/siac43localdemo/exec';

  const props = new Map(Object.entries({
    SIAC_GMAIL_ENABLED: 'false',
    SIAC_GMAIL_SETUP_ENABLED: 'true',
    SIAC_GMAIL_MAIL_ENABLED: options.mailEnabled === true ? 'true' : 'false',
    SIAC_GMAIL_OWNER_EMAIL: ownerEmail,
    SIAC_GMAIL_FOUNDER_EMAIL: options.founderEmail ?? 'siac44fundadordemo@gmail.com',
    SIAC_GMAIL_SPREADSHEET_ID: 'localDemoWorkbook43Id12345',
    SIAC_GMAIL_JOURNAL_ID: 'localDemoJournal43Id123456',
    SIAC_GMAIL_EVIDENCE_FOLDER_ID: 'localDemoEvidence43Id12345',
    SIAC_GMAIL_DOCS_FOLDER_ID: 'localDemoDocs43Id12345678',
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
    active: ownerEmail,
    effective: ownerEmail,
    locked: false,
    sheets: [],
    metadata: [],
    driveFiles: new Map(),
    storage: new Map(),
    pendingAuthAccountByState: new Map(),
    serial: 0,
    clockOffsetMs: 0,
    mailQuota: options.mailQuota ?? 100,
    sentEmails: [],
    fault: null,
    rpcLog: [],
  };

  function parseA1Range(range) {
    const bang = String(range || '').indexOf('!');
    const title = bang >= 0 ? range.slice(0, bang).replace(/^'|'$/g, '') : String(range || '');
    const coords = bang >= 0 ? range.slice(bang + 1) : 'A1:B251';
    const match = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/i.exec(coords);
    if (!match) throw new Error(`Rango A1 inválido: ${range}`);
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
      } else if (r.appendDimension) {
        const target = sheets.find(s => s.properties.sheetId === r.appendDimension.sheetId);
        if (target && r.appendDimension.dimension === 'ROWS') {
          target.properties.gridProperties.rowCount += r.appendDimension.length;
        }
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
      if (!state.locked) throw new Error('setProperty requires lock');
      props.set(key, String(value));
    },
    deleteProperty: key => {
      if (!state.locked) throw new Error('deleteProperty requires lock');
      props.delete(key);
    },
  };

  const scriptCache = {
    get(key) {
      const entry = cacheMap.get(key);
      if (!entry) return null;
      if (Date.now() >= entry.expiresAt) {
        cacheMap.delete(key);
        return null;
      }
      return entry.value;
    },
    put(key, value, ttlSeconds) {
      cacheMap.set(key, { value: String(value), expiresAt: Date.now() + Number(ttlSeconds) * 1000 });
    },
    remove(key) {
      cacheMap.delete(key);
    },
  };

  const blob = (raw, type, name) => {
    const buf = Buffer.from(raw);
    return {
      getBytes: () => Array.from(buf, b => b << 24 >> 24),
      getDataAsString: () => buf.toString('utf8'),
      getContentType: () => type,
      getName: () => name,
    };
  };

  const ctx = vm.createContext({
    Date: class extends Date {
      static now() { return super.now() + state.clockOffsetMs; }
      constructor(...args) { if (args.length === 0) super(Date.now() + state.clockOffsetMs); else super(...args); }
    },
    CacheService: { getScriptCache: () => scriptCache },
    PropertiesService: { getScriptProperties: () => properties },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => {
          if (state.locked) return false;
          state.locked = true;
          return true;
        },
        releaseLock: () => {
          if (state.locked) state.locked = false;
        },
      }),
    },
    Session: {
      getActiveUser: () => ({ getEmail: () => state.active }),
      getEffectiveUser: () => ({ getEmail: () => state.effective }),
    },
    MailApp: {
      getRemainingDailyQuota: () => state.mailQuota,
      sendEmail: message => {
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
      createHtmlOutputFromFile: name => ({ getContent: () => byName.get(`${name}.html`) || '' }),
    },
    UrlFetchApp: {
      fetch(url, fetchOpts) {
        if (url === 'https://oauth2.googleapis.com/token') {
          const payloadStr = String(fetchOpts?.payload || '');
          const params = new URLSearchParams(payloadStr);
          const code = params.get('code') || '';
          const account = state.pendingAuthAccountByState.get(code);
          if (!account) {
            return { getResponseCode: () => 400, getContent: () => [], getContentText: () => '{"error":"invalid_grant"}' };
          }
          state.pendingAuthAccountByState.delete(code);
          const nowSec = Math.floor(Date.now() / 1000);
          const body = JSON.stringify({
            id_token: makeIdToken({
              iss: 'https://accounts.google.com',
              sub: account.sub,
              email: account.email,
              email_verified: true,
              aud: clientId,
              nonce: account.nonce,
              iat: nowSec - 5,
              exp: nowSec + 600,
            }),
            access_token: 'mock-access-token',
          });
          return {
            getResponseCode: () => 200,
            getContent: () => Array.from(Buffer.from(body)),
            getContentText: () => body,
          };
        }
        const body = JSON.stringify(jwks);
        return {
          getResponseCode: () => 200,
          getContent: () => Array.from(Buffer.from(body)),
          getContentText: () => body,
        };
      },
    },
    Drive: {
      Files: {
        generateIds: ({ count = 1 } = {}) => ({
          ids: Array.from({ length: count }, () => `drive_file_${++state.serial}_${randomUUID().slice(0, 8)}`),
        }),
        create(resource, mediaBlob) {
          const id = resource.id || `drive_doc_${++state.serial}_${randomUUID().slice(0, 8)}`;
          const bytes = mediaBlob ? Buffer.from(mediaBlob.getBytes()) : Buffer.alloc(0);
          state.driveFiles.set(id, { ...resource, id, bytes });
          return { id };
        },
        get(id) {
          if (state.driveFiles.has(id)) {
            const f = state.driveFiles.get(id);
            return {
              id,
              name: f.name || id,
              mimeType: f.mimeType || 'application/octet-stream',
              ownedByMe: true,
              shared: false,
              trashed: false,
              parents: f.parents || [],
              owners: [{ emailAddress: ownerEmail, permissionId: 'owner-perm' }],
            };
          }
          const type = id === props.get('SIAC_GMAIL_SPREADSHEET_ID') ? 'spreadsheet' : 'folder';
          return {
            id,
            mimeType: `application/vnd.google-apps.${type}`,
            ownedByMe: true,
            shared: false,
            trashed: false,
            owners: [{ emailAddress: ownerEmail, permissionId: 'owner-perm' }],
          };
        },
        list() {
          return { files: [] };
        },
      },
      Permissions: {
        list() {
          return {
            permissions: [{ id: 'owner-perm', emailAddress: ownerEmail, role: 'owner', type: 'user' }],
          };
        },
      },
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA-256' },
      Charset: { UTF_8: 'UTF-8' },
      computeDigest: (_, value) => Array.from(createHash('sha256').update(value).digest(), b => b << 24 >> 24),
      computeHmacSha256Signature: (bytes, key) =>
        Array.from(createHmac('sha256', Buffer.from(key)).update(Buffer.from(bytes)).digest(), b => b << 24 >> 24),
      base64EncodeWebSafe: bytes => Buffer.from(Array.from(bytes, b => b & 255)).toString('base64url'),
      base64Encode: bytes => Buffer.from(Array.from(bytes, b => b & 255)).toString('base64'),
      base64Decode: text => Array.from(Buffer.from(text, 'base64'), b => b << 24 >> 24),
      newBlob: (raw, type, name) => blob(raw, type, name),
      zip: (parts, name) => blob(zipStore(parts.map(p => [p.getName(), Buffer.from(p.getBytes())])), 'application/zip', name),
      getUuid: () => randomUUID(),
      formatDate: (date, timeZone, format) => {
        const d = date instanceof Date ? date : new Date(date);
        const tz = timeZone || 'America/Bogota';
        const parts = new Intl.DateTimeFormat('en-CA', {
          timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
        }).formatToParts(d);
        const get = t => (parts.find(p => p.type === t) || {}).value || '';
        if (format === 'yyyy-MM-dd') return `${get('year')}-${get('month')}-${get('day')}`;
        return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
      },
    },
    Sheets: {
      Spreadsheets: {
        get(id, { ranges } = {}) {
          const all = {
            sheets: ranges
              ? ranges.map(range => state.sheets.find(s => s.properties.title === range.split('!')[0])).filter(Boolean)
              : state.sheets.map(s => ({ properties: s.properties })),
            developerMetadata: state.metadata,
          };
          return plain(all);
        },
        batchUpdate({ requests }) {
          applySheetBatch(plain(requests));
          return { replies: requests.map(() => ({})) };
        },
        Values: {
          get(id, range) {
            const parsed = parseA1Range(range);
            const sheet = state.sheets.find(s => s.properties.title === parsed.title);
            if (!sheet) throw new Error(`No existe la pestaña: ${parsed.title}`);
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
            const parsed = parseA1Range(range);
            const sheet = state.sheets.find(s => s.properties.title === parsed.title);
            if (!sheet) throw new Error(`No existe la pestaña: ${parsed.title}`);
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
              setValues: values => {
                for (let rIdx = 0; rIdx < values.length; rIdx++) {
                  while (rows.length <= row - 1 + rIdx) rows.push({ values: [] });
                  const target = rows[row - 1 + rIdx].values;
                  while (target.length < col - 1 + values[rIdx].length) target.push({});
                  for (let cIdx = 0; cIdx < values[rIdx].length; cIdx++) {
                    target[col - 1 + cIdx] = { userEnteredValue: { stringValue: String(values[rIdx][cIdx]) } };
                  }
                }
              },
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

  function loginViaOidc(email, sub) {
    const proof = digest(`seed-proof:${email}:${++state.serial}`);
    const challenge = digest(proof);
    const began = plain(ctx.authBegin({ challenge }));
    if (!began.ok) throw new Error(`Seed authBegin falló: ${JSON.stringify(began)}`);
    const authUrl = new URL(began.data.authorizationUrl);
    const oauthState = authUrl.searchParams.get('state');
    const nonce = authUrl.searchParams.get('nonce');
    const code = `seed-code-${++state.serial}`;
    state.pendingAuthAccountByState.set(code, { email, sub, nonce });
    const out = ctx.doGet({
      parameter: { code, state: oauthState },
      parameters: { code: [code], state: [oauthState] },
    });
    const html = out.getContent();
    const match = /<code id="siac-gmail-handoff">([A-Za-z0-9_-]{43})<\/code>/.exec(html);
    if (!match) throw new Error(`Seed OIDC callback falló para ${email}`);
    const redeemed = plain(ctx.authRedeem({ attemptId: began.data.attemptId, proof, handoff: match[1] }));
    if (!redeemed.ok) throw new Error(`Seed authRedeem falló: ${JSON.stringify(redeemed)}`);
    return redeemed.data.session;
  }

  function rpcOk(action, payload, token) {
    const res = plain(ctx.rpc(action, payload, token));
    if (!res.ok) throw new Error(`Seed RPC ${action} falló: ${JSON.stringify(res)}`);
    return res.data;
  }

  // Bootstrap & seed Ingeniería de Sistemas (alta-2025)
  const initRes = ctx.siacGmailInitializeFromEditor_();
  if (initRes.status !== 'initialized') throw new Error('No se pudo inicializar el runtime SIAC 4.3');
  const bootInvite = ctx.siacGmailBootstrapInviteFromEditor_({
    requestId: 'boot-planeacion-1',
    email: 'planeacion.ucc@gmail.com',
  });
  props.set('SIAC_GMAIL_ENABLED', 'true');

  // Observe bootstrap candidate via admissionCode
  {
    const proof = digest('boot-planeacion-proof');
    const challenge = digest(proof);
    const began = plain(ctx.authBegin({ challenge, admissionCode: bootInvite.admissionCode }));
    const authUrl = new URL(began.data.authorizationUrl);
    const code = `boot-code-${++state.serial}`;
    state.pendingAuthAccountByState.set(code, {
      email: 'planeacion.ucc@gmail.com',
      sub: 'sub-planeacion-ucc',
      nonce: authUrl.searchParams.get('nonce'),
    });
    ctx.siacGmailRuntime_().auth.callback({ code, state: authUrl.searchParams.get('state') });
    ctx.siacGmailBootstrapBindFromEditor_({
      requestId: 'boot-planeacion-bind-1',
      principalId: bootInvite.principalId,
      sub: 'sub-planeacion-ucc',
    });
  }

  let adminToken = loginViaOidc('planeacion.ucc@gmail.com', 'sub-planeacion-ucc');
  rpcOk('syncPrograms', {}, adminToken);

  const ingProgramId = 'prog-fe7aa937d845b3bd0dead710';

  // Dar a Planeación administración + coordinación + aprobación sobre Ingeniería de Sistemas
  rpcOk('siac43UserUpdate', {
    requestId: 'seed-upd-planeacion',
    principalId: bootInvite.principalId,
    fullName: 'Dirección de Planeación UCC',
    areaId: 'PLA',
    grants: [
      { role: 'admin' },
      { role: 'coordination', programId: ingProgramId },
      { role: 'approver', programId: ingProgramId },
    ],
  }, adminToken);
  adminToken = loginViaOidc('planeacion.ucc@gmail.com', 'sub-planeacion-ucc');

  // Conservar a Planeación Demo SIAC como admin existente antes de migrar al fundador
  const planeacionDemoInv = rpcOk('siac43UserInvite', {
    requestId: 'seed-inv-planeacion-demo',
    email: 'siac44.planeacion.demo@gmail.com',
    fullName: 'Planeación Demo SIAC',
    areaId: 'PLA',
    grants: [{ role: 'admin' }],
  }, adminToken);
  loginViaOidc('siac44.planeacion.demo@gmail.com', 'sub-siac44-planeacion-demo-gmail-com');

  // Habilitar aprobadores de Planeación para doble autorización de programas
  rpcOk('siac43ProgramApproversSet', {
    operationId: randomUUID(),
    principalIds: [bootInvite.principalId, planeacionDemoInv.principalId],
  }, adminToken);

  // Migrar al fundador siac44fundadordemo@gmail.com (sin iniciar sesión todavía para validar 1er ingreso directo)
  ctx.siac43MigrateFounderFromEditor_({
    requestId: 'seed-migrate-founder-1',
    email: props.get('SIAC_GMAIL_FOUNDER_EMAIL'),
    fullName: 'Fundador Demo SIAC',
  });

  const report = rpcOk('createReport', {
    programId: ingProgramId,
    macrostructureId: 'alta-2025',
    title: 'Autoevaluación de Alta Calidad — Ingeniería de Sistemas 2026',
    period: '2026-2',
    reportYear: 2026,
    requestId: randomUUID(),
  }, adminToken);

  // Invitar y vincular revisor (revisor.ing@gmail.com)
  const revInv = rpcOk('siac43UserInvite', {
    requestId: 'seed-inv-revisor',
    email: 'revisor.ing@gmail.com',
    fullName: 'Carlos Mendoza (Revisor Par)',
    areaId: 'SAC',
    grants: [{ role: 'reviewer', programId: ingProgramId, reportId: report.id }],
  }, adminToken);
  loginViaOidc('revisor.ing@gmail.com', 'sub-revisor-ing');

  // Invitar y vincular autor de otra área (BIE) asignado a Factor 9 para validar aislamiento de Mis pendientes
  const bieInv = rpcOk('siac43UserInvite', {
    requestId: 'seed-inv-bie',
    email: 'autor.bie@gmail.com',
    fullName: 'Laura Gómez (Bienestar)',
    areaId: 'BIE',
    grants: [{ role: 'author', programId: ingProgramId, reportId: report.id, sectionId: 'p5035' }],
  }, adminToken);
  loginViaOidc('autor.bie@gmail.com', 'sub-autor-bie');

  const wf = rpcOk('workflowActivate', {
    reportId: report.id,
    reviewerId: revInv.principalId,
    operationId: randomUUID(),
  }, adminToken);

  const assignList = [
    { sectionId: 'p5035', assignees: [bieInv.principalId], dueDate: '2027-04-30', areaId: 'BIE', aspectIds: ['ASP-39'] },
  ];

  if (options.seedScopedCoordinator === true) {
    rpcOk('siac43UserInvite', {
      requestId: 'seed-inv-coordinacion',
      email: 'coord.noadmin@gmail.com',
      fullName: 'Coordinadora Programa',
      areaId: 'D ING',
      grants: [{ role: 'coordination', programId: ingProgramId }],
    }, adminToken);
    loginViaOidc('coord.noadmin@gmail.com', 'sub-coord-noadmin');
  }

  if (options.seedAutorIng !== false) {
    const ingInv = rpcOk('siac43UserInvite', {
      requestId: 'seed-inv-autor-ing',
      email: 'autor.ing@gmail.com',
      fullName: 'Andrés Ramírez (Ingeniería)',
      areaId: 'D ING',
      grants: [{ role: 'author', programId: ingProgramId, reportId: report.id, sectionId: 'p868' }],
    }, adminToken);
    loginViaOidc('autor.ing@gmail.com', 'sub-autor-ing');
    assignList.push({
      sectionId: 'p868',
      assignees: [ingInv.principalId],
      dueDate: '2027-03-31',
      areaId: 'D ING',
      aspectIds: ['ASP-01'],
    });
  }

  rpcOk('siac43AssignMatrix', {
    programId: ingProgramId,
    reportId: report.id,
    editionId: wf.editionId,
    expectedRevision: wf.revision,
    operationId: randomUUID(),
    assignments: assignList,
  }, adminToken);

  // Cerrar sesiones semilla efímeras para iniciar limpio desde navegador
  cacheMap.clear();

  function listKnownUsers() {
    const runtime = ctx.siacGmailRuntime_();
    return runtime.transaction(store => {
      const view = runtime.registry.state(store);
      return [...view.principals.values()]
        .filter(p => p.status !== 'revoked')
        .map(p => ({
          email: p.email,
          fullName: p.fullName || p.name || p.email,
          areaId: p.areaId || '',
          status: p.status,
          sub: p.identity?.sub || `sub-${p.email.replace(/[^a-z0-9]/gi, '-')}`,
        }));
    });
  }

  function revokeUserForTest(email) {
    const runtime = ctx.siacGmailRuntime_();
    return runtime.transaction(store => {
      const view = runtime.registry.state(store);
      const target = [...view.principals.values()].find(p => p.email === email && p.status !== 'revoked');
      if (!target) return false;
      const actor = [...view.principals.values()].find(p =>
        p.active === true && p.grants?.some(g => g.role === 'owner_admin')) ||
        [...view.principals.values()].find(p =>
          p.active === true && p.grants?.some(g => g.role === 'admin') && p.id !== target.id);
      if (!actor) return false;
      runtime.registry.mutate(store, { id: actor.id, epoch: actor.epoch }, {
        action: 'revoke',
        requestId: randomUUID(),
        principalId: target.id,
      });
      return true;
    });
  }

  return { pkg, byName, ctx, state, listKnownUsers, revokeUserForTest };
}

function renderLocalGasBridgeScript() {
  return `<script>
window.__SIAC43_LOCAL_OIDC__ = true;
(function() {
  function Runner(successFn, failureFn) {
    this._ok = successFn;
    this._err = failureFn;
  }
  Runner.prototype.withSuccessHandler = function(fn) {
    return new Runner(fn, this._err);
  };
  Runner.prototype.withFailureHandler = function(fn) {
    return new Runner(this._ok, fn);
  };
  function invoke(self, method, args) {
    fetch('/__gas_run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: method, args: args })
    })
      .then(function(r) { return r.json(); })
      .then(function(data) { if (self._ok) self._ok(data); })
      .catch(function(e) { if (self._err) self._err(e); });
  }
  Runner.prototype.authBegin = function(input) { invoke(this, 'authBegin', [input]); };
  Runner.prototype.authRedeem = function(input) { invoke(this, 'authRedeem', [input]); };
  Runner.prototype.authLogout = function(token) { invoke(this, 'authLogout', [token]); };
  Runner.prototype.authLocalRequestCode = function(input) { invoke(this, 'authLocalRequestCode', [input]); };
  Runner.prototype.authLocalVerifyCode = function(input) { invoke(this, 'authLocalVerifyCode', [input]); };
  Runner.prototype.authLocalChangePassword = function(input) { invoke(this, 'authLocalChangePassword', [input]); };
  Runner.prototype.authLocalLogin = function(input) { invoke(this, 'authLocalLogin', [input]); };
  Runner.prototype.authLocalRecoverRequest = function(input) { invoke(this, 'authLocalRecoverRequest', [input]); };
  Runner.prototype.authLocalRecoverConfirm = function(input) { invoke(this, 'authLocalRecoverConfirm', [input]); };
  Runner.prototype.rpc = function(action, payload, token) { invoke(this, 'rpc', [action, payload, token]); };
  window.google = window.google || {};
  window.google.script = window.google.script || {};
  window.google.script.run = new Runner(null, null);
})();
</script>`;
}

function renderMockGoogleOidcPage(users, oauthState, nonce) {
  const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const buttons = users.map(u => {
    const href = `/mock-google-oidc/select?email=${encodeURIComponent(u.email)}&sub=${encodeURIComponent(u.sub)}&state=${encodeURIComponent(oauthState)}&nonce=${encodeURIComponent(nonce)}`;
    return `<li style="margin:.5rem 0;">
      <a data-oidc-email="${esc(u.email)}" href="${esc(href)}"
         style="display:block;padding:.75rem 1rem;border:1px solid #b4c5cc;border-radius:.3rem;text-decoration:none;color:#002642;background:#f8fbfc;">
        <strong>${esc(u.fullName)}</strong><br>
        <span style="color:#5f5e5e;font-size:.92rem;">${esc(u.email)}${u.areaId ? ' · Área ' + esc(u.areaId) : ''}</span>
      </a>
    </li>`;
  }).join('');

  return `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Seleccionar cuenta de Google — SIAC Local</title>
</head>
<body style="font-family:Trebuchet MS,Calibri,sans-serif;max-width:460px;margin:2rem auto;padding:1rem;color:#163347;background:#f2f6f7;">
  <main style="background:#fff;border:1px solid #b4c5cc;border-top:4px solid #00acc9;padding:1.25rem;">
    <h1 style="margin:0 0 .5rem;font-size:1.3rem;color:#002642;">Continuar con Google (entorno local)</h1>
    <p style="margin:0 0 1rem;color:#5f5e5e;">Seleccione una cuenta institucional autorizada:</p>
    <ul style="list-style:none;padding:0;margin:0;">${buttons}</ul>
    <form method="get" action="/mock-google-oidc/select" style="margin-top:1rem;border-top:1px solid #b4c5cc;padding-top:.85rem;">
      <input type="hidden" name="state" value="${esc(oauthState)}">
      <input type="hidden" name="nonce" value="${esc(nonce)}">
      <label style="display:block;font-weight:700;margin-bottom:.3rem;">Otra cuenta (prueba de rechazo o sub):</label>
      <input name="email" type="email" required placeholder="correo@gmail.com" style="width:100%;padding:.45rem;margin-bottom:.5rem;">
      <input name="sub" type="hidden" value="">
      <button type="submit" style="padding:.5rem .9rem;background:#002642;color:#fff;border:0;border-radius:.2rem;cursor:pointer;">Continuar</button>
    </form>
  </main>
</body>
</html>`;
}

function startServer(options = {}) {
  const port = options.port ?? 0;
  const runtime = createGasDemoRuntime(options);

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host || `${HOST}:${port}`}`);

    if (req.method === 'GET' && reqUrl.pathname === '/') {
      if (reqUrl.searchParams.has('code') && reqUrl.searchParams.has('state')) {
        const code = reqUrl.searchParams.get('code') || '';
        const oauthState = reqUrl.searchParams.get('state') || '';
        const out = runtime.ctx.doGet({
          parameter: { code, state: oauthState },
          parameters: { code: [code], state: [oauthState] },
        });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(out.getContent());
        return;
      }
      const indexHtml = runtime.byName.get('GmailIndex.html');
      const clientHtml = runtime.byName.get('GmailClient.html');
      const page = indexHtml.replace(
        /<\?!=\s*siacGmailIncludeClient_\(\);\s*\?>/,
        () => `${renderLocalGasBridgeScript()}\n${clientHtml}`
      );
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(page);
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/mock-google-oidc') {
      const oauthState = reqUrl.searchParams.get('state') || '';
      const nonce = reqUrl.searchParams.get('nonce') || '';
      const users = runtime.listKnownUsers();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(renderMockGoogleOidcPage(users, oauthState, nonce));
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/mock-google-oidc/select') {
      const email = reqUrl.searchParams.get('email') || '';
      const sub = reqUrl.searchParams.get('sub') || `sub-${email.replace(/[^a-z0-9]/gi, '-')}`;
      const oauthState = reqUrl.searchParams.get('state') || '';
      const nonce = reqUrl.searchParams.get('nonce') || '';
      const code = `local-code-${++runtime.state.serial}`;
      runtime.state.pendingAuthAccountByState.set(code, { email, sub, nonce });
      res.writeHead(302, {
        Location: `/?code=${encodeURIComponent(code)}&state=${encodeURIComponent(oauthState)}`,
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/__gas_run') {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', async () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const { method, args } = body;
          const allowedMethods = [
            'authBegin', 'authRedeem', 'authLogout',
            'authLocalRequestCode', 'authLocalVerifyCode', 'authLocalChangePassword',
            'authLocalLogin', 'authLocalRecoverRequest', 'authLocalRecoverConfirm',
            'rpc',
          ];
          if (!allowedMethods.includes(method)) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: { code: 'INVALID_ACTION', message: 'Método inválido.' } }));
            return;
          }
          const rpcAction = method === 'rpc' ? (args?.[0] || '') : method;
          const call = {
            method,
            action: rpcAction,
            at: Date.now(),
            ...(rpcAction === 'siac43MyWorkspace' ? { includeBundle: args?.[1]?.includeBundle === true } : {}),
          };
          runtime.state.rpcLog.push(call);
          res.once('finish', () => {
            call.completed = true;
            call.durationMs = Date.now() - call.at;
          });

          const forcedHeader = req.headers['x-dev-force-error'];
          const fault = runtime.state.fault;
          const matchesFault = fault && (!fault.action || (method === 'rpc' && rpcAction === fault.action));
          if (matchesFault) {
            if (fault.once !== false) runtime.state.fault = null;
            if (fault.delayMs > 0) {
              await new Promise(r => setTimeout(r, fault.delayMs));
            }
            if (fault.code) {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok: false, error: { code: fault.code, message: fault.message ?? 'Error simulado en servidor local.' } }));
              return;
            }
          } else if (forcedHeader) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok: false, error: { code: String(forcedHeader), message: 'Error simulado en servidor local.' } }));
            return;
          }

          const result = plain(runtime.ctx[method](...(Array.isArray(args) ? args : [])));
          if (matchesFault && fault.omitBundle && rpcAction === 'siac43MyWorkspace' && result?.ok && result.data) {
            delete result.data.bundle;
          }
          if (method === 'authBegin' && result?.ok && result.data?.authorizationUrl) {
            const googleUrl = new URL(result.data.authorizationUrl);
            const localOidc = new URL(`http://${req.headers.host}/mock-google-oidc`);
            localOidc.search = googleUrl.search;
            result.data.authorizationUrl = localOidc.href;
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: err.message } }));
        }
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('No encontrado');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      const actualPort = server.address().port;
      resolve({
        server,
        port: actualPort,
        url: `http://${HOST}:${actualPort}`,
        state: runtime.state,
        setFault(fault) { runtime.state.fault = fault || null; },
        clearFault() { runtime.state.fault = null; },
        getRpcLog() { return plain(runtime.state.rpcLog); },
        resetRpcLog() { runtime.state.rpcLog.length = 0; },
        revokeUserForTest: email => runtime.revokeUserForTest(email),
        advanceClock: ms => { runtime.state.clockOffsetMs += ms; },
        close: () => new Promise(done => server.close(() => done())),
      });
    });
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT ?? 3043);
  startServer({ port }).then(srv => {
    console.log(`SIAC 4.3 prototipo local: ${srv.url}`);
    console.log('Actores semilla: planeacion.ucc@gmail.com | autor.ing@gmail.com | revisor.ing@gmail.com | autor.bie@gmail.com');
  }).catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = { startServer, createGasDemoRuntime };
