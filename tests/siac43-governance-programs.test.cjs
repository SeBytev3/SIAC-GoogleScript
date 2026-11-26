'use strict';

const assert = require('node:assert/strict');
const { createHash, createHmac, generateKeyPairSync, sign } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { assertGasCompatibility } = require('../profiles/gmail42/integration/gas-syntax-guard.cjs');

const ROOT = path.resolve(__dirname, '..');
const STAGE43_SCRIPT = path.join(ROOT, 'scripts', 'stage-siac43-gmail.cjs');
const DOMAIN43_FILE = path.join(ROOT, 'profiles', 'gmail43', 'src', 'Siac43Domain.gs');
const MODEL43_FILE = path.join(ROOT, 'profiles', 'gmail43', 'src', 'Siac43Model.gs');

const plain = value => JSON.parse(JSON.stringify(value));
const digest = input => createHash('sha256').update(input).digest('base64url');
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'siac43-gov-prog-kid', alg: 'RS256', use: 'sig' };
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

function createGovProgramsHarness(options = {}) {
  const { buildPackage } = require(STAGE43_SCRIPT);
  const pkg = options.pkg ?? buildPackage(options.buildOptions);

  const owner = options.ownerEmail ?? 'custodio.piloto@gmail.com';
  const founder = options.founderEmail ?? 'siac44.fundadordemo@gmail.com';
  const clientId = 'siac43-govprog-synthetic.apps.googleusercontent.com';
  const clientSecret = 'synthetic-client-secret';
  const redirectUri = 'https://script.google.com/macros/s/siac43govprogsynthetic/exec';

  const props = options.shared?.props ?? new Map(Object.entries({
    SIAC_GMAIL_ENABLED: 'false',
    SIAC_GMAIL_SETUP_ENABLED: 'true',
    SIAC_GMAIL_OWNER_EMAIL: owner,
    SIAC_GMAIL_FOUNDER_EMAIL: founder,
    SIAC_GMAIL_SPREADSHEET_ID: 'privateWorkbookSiac43GovProg',
    SIAC_GMAIL_JOURNAL_ID: 'protectedJournalSiac43GovProg',
    SIAC_GMAIL_EVIDENCE_FOLDER_ID: 'privateEvidenceSiac43GovProg',
    SIAC_GMAIL_DOCS_FOLDER_ID: 'privateDocsSiac43GovProg',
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
    now: 1795600000000,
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
        const target = sheets.find(s => s.properties.sheetId === sheetId);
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
          return `${parts.find(p => p.type === 'year').value}-${parts.find(p => p.type === 'month').value}-${parts.find(p => p.type === 'day').value}`;
        }
        throw new Error(`Unsupported formatDate: ${format}`);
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

  function beginLogin(email, sub, admissionCode) {
    const proof = digest(`proof:${email}:${++state.serial}`);
    const challenge = digest(proof);
    const began = plain(ctx.authBegin({ challenge, ...(admissionCode ? { admissionCode } : {}) }));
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
    };
    const out = ctx.doGet({
      parameter: { code: `code-${++state.serial}`, state: oauthState },
      parameters: { code: [`code-${state.serial}`], state: [oauthState] },
    });
    const html = out.getContent();
    const match = /<code id="siac-gmail-handoff">([A-Za-z0-9_-]{43})<\/code>/.exec(html);
    assert.ok(match, 'OIDC callback did not emit handoff');
    return { attemptId: began.data.attemptId, proof, handoff: match[1], html };
  }

  function loginDirect(email, sub) {
    const { html, ...handoff } = beginLogin(email, sub);
    const redeemed = plain(ctx.authRedeem(handoff));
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
    props.set('SIAC_GMAIL_ENABLED', 'true');
    const session = loginDirect(email, sub);
    return { principalId: boot.principalId ?? session.principalId, token: session.session, email };
  }

  function bootstrapLegacyAdmin() {
    const email = 'admin.legado@gmail.com';
    const sub = 'sub-admin-legado';
    assert.equal(ctx.siacGmailInitializeFromEditor_().status, 'initialized');
    const invite = ctx.siacGmailBootstrapInviteFromEditor_({ requestId: 'legacy-admin-invite', email });
    props.set('SIAC_GMAIL_ENABLED', 'true');
    beginLogin(email, sub, invite.admissionCode);
    ctx.siacGmailBootstrapBindFromEditor_({ requestId: 'legacy-admin-bind', principalId: invite.principalId, sub });
    return loginDirect(email, sub).session;
  }

  function appendJournalEvent(event) {
    const rt = ctx.siacGmailRuntime_();
    rt.journalTransaction((_events, append) => {
      append(event);
    });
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
    return createGovProgramsHarness({
      pkg,
      ownerEmail: owner,
      founderEmail: founder,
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
    founder,
    bootstrapFounder,
    bootstrapLegacyAdmin,
    loginDirect,
    appendJournalEvent,
    rpc,
    rpcOk,
    reloadVm,
  };
}

function bindProgramAdmin(h, founder, suffix) {
  const email = `approver.${suffix}@gmail.com`;
  const { principalId } = h.rpcOk('siac43UserInvite', {
    requestId: `gov-approver-${suffix}`,
    email,
    fullName: `Planeación ${suffix}`,
    areaId: 'PLA',
    grants: [{ role: 'admin' }],
  }, founder.token);
  return { principalId, token: h.loginDirect(email, `sub-approver-${suffix}`).session };
}

function readProgramJournal(h) {
  return h.ctx.siacGmailRuntime_().journalTransaction(events => plain(events));
}

function createAliasedReportsFixture() {
  const h = createGovProgramsHarness();
  const founder = h.bootstrapFounder();
  const ids = { legacy: 'legado-a1b', sibling: 'hermano-a1b', canonical: 'publico-a1b', a: uuid(8701), b: uuid(8702) };
  const at = '2026-11-19T10:00:00.000Z';
  const actor = { email: 'coord.a1b@actors.siac.invalid', role: 'coordinator' };
  const append = (n, action, data) => h.appendJournalEvent({ v: 1, id: uuid(n), at, actor, action, data });
  for (const [i, id] of [ids.legacy, ids.sibling, ids.canonical].entries()) {
    append(8710 + i, 'createProgram', { id, name: `Programa sintético ${i + 1}` });
  }
  for (const [i, [id, programId]] of [[ids.a, ids.legacy], [ids.b, ids.canonical]].entries()) {
    append(8713 + i, 'createReport', {
      report: { id, programId, macrostructureId: 'alta-2025', title: `Informe ${i + 1}`, period: '2026-1' },
      macrostructureTitle: 'Macroestructura sintética',
      nodes: [
        { id: 'seccion-a', parentId: null, title: 'Sección A', kind: 'section' },
        { id: 'seccion-b', parentId: null, title: 'Sección B', kind: 'section' },
      ],
    });
  }
  h.appendJournalEvent({
    v: 3, id: uuid(8715), at, actor, action: 'siac43ReconcileCatalog',
    data: { command: {
      operationId: uuid(8716),
      programAliases: [ids.legacy, ids.sibling].map(legacyId => ({ legacyId, canonicalId: ids.canonical })),
      officialPrograms: [], archiveProgramIds: [], archiveReportIds: [],
      archiveModelItems: [], restoreOfficialModelItems: [],
    } },
  });
  return { h, founder, ids };
}

test('A.1b la identidad sellada de A y B acota los grants crudos, sin equivalencia por alias hermano', () => {
  const { h, ids } = createAliasedReportsFixture();
  const events = readProgramJournal(h);
  const { ctx } = h.reloadVm();
  const state = ctx.siacReplay_(events);
  const origins = ctx.siac43ReportOrigins_(events);
  const resolve = (id, programId) => ctx.siac43ReportRef_(state, origins, id, programId);
  const a = resolve(ids.a, ids.canonical);
  const b = resolve(ids.b, ids.canonical);
  assert.equal(a.entry, state.reports.get(ids.a));
  assert.equal(a.entry.report.programId, ids.canonical);
  assert.equal(a.sealedId, ids.legacy);
  assert.equal(a.publicId, ids.canonical);
  assert.equal(b.sealedId, ids.canonical);
  assert.equal(resolve(ids.a, ids.legacy).entry, a.entry);
  assert.equal(resolve(ids.a, ids.sibling), null);
  assert.equal(resolve(ids.b, ids.legacy), null);
  assert.equal(resolve(ids.b, ids.sibling), null);
  assert.equal(resolve(uuid(8799), ids.canonical), null);
  assert.equal(ctx.siac43ReportRef_(state, undefined, ids.a, ids.canonical), null);

  const grantL = Object.freeze({ role: 'coordination', programId: ids.legacy });
  const grantC = Object.freeze({ role: 'coordination', programId: ids.canonical });
  const grantSibling = Object.freeze({ role: 'coordination', programId: ids.sibling });
  const scopedC = Object.freeze({ role: 'author', programId: ids.canonical, reportId: ids.a, sectionId: 'seccion-a' });
  const principal = (grant, active = true) => Object.freeze({ active, grants: Object.freeze([grant]) });
  const matches = (ref, grant) => ctx.siac43ReportGrantMatches_(ref, grant);
  assert.equal(matches(a, grantL), true);
  assert.equal(matches(b, grantL), false);
  assert.equal(matches(a, grantC), false);
  assert.equal(matches(b, grantC), true);
  assert.equal(matches(a, grantSibling), false);
  assert.equal(matches(a, scopedC), true);
  assert.equal(matches(b, scopedC), false);
  assert.equal(matches(a, { ...scopedC, programId: ids.legacy }), true);
  assert.equal(matches(a, { ...scopedC, programId: ids.sibling }), false);
  assert.equal(matches(a, { ...scopedC, sectionId: 'seccion-ausente' }), false);

  const canCreate = (grant, programId, active) =>
    ctx.siac43CanCreateReportForProgram_(state, principal(grant, active), programId);
  assert.equal(canCreate(grantL, ids.canonical), false);
  assert.equal(canCreate(grantL, ids.legacy), false, 'un alias archivado no admite altas');
  assert.equal(canCreate(grantC, ids.canonical, false), false);
  assert.equal(canCreate(scopedC, ids.canonical), false);
  assert.equal(canCreate(grantC, ids.canonical), true);
  assert.deepEqual(readProgramJournal(h), events);
});

test('A.1b el puerto de lectura por informe preserva fuente congelada, alcance parcial y exportación íntegra', () => {
  const { h, ids } = createAliasedReportsFixture();
  const events = readProgramJournal(h);
  const { ctx } = h;
  const state = ctx.siacReplay_(events);
  const origins = ctx.siac43ReportOrigins_(events);
  const ref = ctx.siac43ReportRef_(state, origins, ids.a, ids.canonical);
  const { entry } = ref;
  const GasMap = vm.runInContext('Map', ctx);
  entry.sections.get('seccion-a').content = 'Contenido vivo';
  const frozen = { editionId: uuid(8720), state: 'Aprobado', snapshot: { sections: new GasMap(
    [...entry.sections].map(([id, section]) => [id, { ...section, content: `Congelado ${id}` }]),
  ) } };
  const live = { editionId: uuid(8721), state: 'Devuelto' };
  entry.workflow = { editionId: live.editionId, editions: new GasMap([[frozen.editionId, frozen], [live.editionId, live]]) };
  const principal = (programId, role, scope = {}) => ({
    active: true, journalActorKey: 'lectura.a1b@actors.siac.invalid', grants: [{ role, programId, ...scope }],
  });
  const l = principal(ids.legacy, 'coordination');
  const c = principal(ids.canonical, 'coordination');
  const reader = principal(ids.canonical, 'reader', { reportId: ids.a, sectionId: 'seccion-a' });
  const options = { editionId: frozen.editionId, source: 'frozen', programId: ids.canonical, reportId: ids.a };
  const view = (p, request = options) => ctx.siacEnvelope_(() => ctx.siacGmailReportView_(entry, p, request, ref));
  const integral = view(l);
  assert.equal(integral.ok, true, JSON.stringify(integral.error));
  assert.equal(integral.data.canExport, true);
  assert.equal(integral.data.source, frozen.snapshot);
  assert.equal(view(c).error?.code, 'NOT_FOUND');
  assert.equal(view(l, { ...options, programId: ids.sibling }).error?.code, 'NOT_FOUND');
  assert.equal(view(l, { ...options, reportId: ids.b }).error?.code, 'NOT_FOUND');

  const partial = view(reader);
  assert.equal(partial.ok, true);
  assert.equal(partial.data.source, frozen.snapshot);
  assert.deepEqual([...partial.data.sectionIds], ['seccion-a']);
  assert.equal(partial.data.source.sections.get('seccion-a').content, 'Congelado seccion-a');
  assert.equal(partial.data.allowsAnnex('seccion-a', true), false);
  assert.equal(partial.data.allowsTable('seccion-a', 'seccion-b'), false);
  assert.equal(partial.data.canExport, false);
  assert.equal(view(reader, { ...options, editionId: live.editionId, source: 'live' }).error?.code, 'NOT_FOUND');
  assert.equal(view(reader, { ...options, sectionId: 'seccion-b' }).error?.code, 'NOT_FOUND');
  assert.equal(view({ ...reader, grants: [] }).error?.code, 'NOT_FOUND', 'revocación en el padrón actual');
  assert.equal(view({ ...reader, active: false }).error?.code, 'NOT_FOUND');
  assert.deepEqual(readProgramJournal(h), events);
});

test('A.1b el puerto de list proyecta público sin convertir lectura de A en alta ni acceso a B', () => {
  const { h, ids } = createAliasedReportsFixture();
  const { ctx } = h;
  const events = readProgramJournal(h);
  const state = ctx.siacReplay_(events);
  const origins = ctx.siac43ReportOrigins_(events);
  const getList = programId => plain(ctx.siacGmailList_(state, {
    id: `p-${programId}`, journalActorKey: 'coord.a1b@actors.siac.invalid',
    active: true, grants: [{ role: 'coordination', programId }],
  }, ctx.siacGmailRuntime_().config, origins));
  const legacy = getList(ids.legacy);
  const canonical = getList(ids.canonical);
  assert.deepEqual(legacy.reports.map(({ id, programId }) => [id, programId]), [[ids.a, ids.canonical]]);
  assert.deepEqual(canonical.reports.map(({ id, programId }) => [id, programId]), [[ids.b, ids.canonical]]);
  assert.deepEqual(legacy.programs.map(({ id, canCreateReport }) => [id, canCreateReport]), [[ids.canonical, false]]);
  assert.deepEqual(canonical.programs.map(({ id, canCreateReport }) => [id, canCreateReport]), [[ids.canonical, true]]);
  assert.deepEqual(getList(ids.sibling).reports, []);
  assert.deepEqual(readProgramJournal(h), events);
});

test('A.1b Planning muestra ID público y el padrón valida el informe exacto sin retarget de grants', () => {
  const { h, founder, ids } = createAliasedReportsFixture();
  const planning = h.rpcOk('siac42PlanningReports', {}, founder.token);
  assert.deepEqual(planning.reports.map(({ id, programId }) => [id, programId]), [
    [ids.a, ids.canonical], [ids.b, ids.canonical],
  ]);
  assert.deepEqual(planning.programs.map(p => p.id), [ids.canonical]);
  const invite = grants => h.rpc('siac43UserInvite', {
    requestId: 'scope-a1b', email: 'alcance.a1b@gmail.com', fullName: 'Alcance Fixture',
    areaId: 'PLA', grants,
  }, founder.token);
  const a = { role: 'reader', programId: ids.legacy, reportId: ids.a, sectionId: 'seccion-a' };
  const validC = { ...a, programId: ids.canonical };
  const storage = () => plain({ sheets: h.state.sheets, metadata: h.state.metadata });
  const before = storage();
  const events = readProgramJournal(h);
  for (const invalid of [
    { role: 'coordination', programId: ids.legacy },
    { ...a, programId: ids.sibling },
    { ...a, reportId: ids.b },
    { ...a, sectionId: 'seccion-ausente' },
  ]) {
    assert.equal(invite([validC, invalid]).error?.code, 'NOT_FOUND');
    assert.deepEqual(storage(), before, 'un ámbito inválido no guarda una parte de la solicitud');
  }
  const saved = invite([a, validC]);
  assert.equal(saved.ok, true, JSON.stringify(saved.error));
  const readGrants = () => h.rpcOk('siac43UsersList', {}, founder.token).principals
    .find(p => p.id === saved.data.principalId).intendedGrants;
  assert.deepEqual(readGrants().map(g => g.programId).sort(), [ids.legacy, ids.canonical].sort());
  assert.ok(readGrants().every(g => g.reportId === ids.a && g.sectionId === 'seccion-a'));
  assert.equal(invite([a, validC]).data.replayed, true);
  assert.deepEqual(readProgramJournal(h), events);
});

test('A.1a referencia IDs exactos, incluidos archivados, sin confundir homónimos ni modificar Maps', () => {
  const { ctx } = createGovProgramsHarness();
  const GasMap = vm.runInContext('Map', ctx);
  const programs = new GasMap([
    ['programa-a', Object.freeze({ id: 'programa-a', name: 'Programa homónimo' })],
    ['programa-b', Object.freeze({ id: 'programa-b', name: 'Programa homónimo' })],
    ['archivado', Object.freeze({ id: 'archivado', name: 'Programa archivado', archived: true })],
    ['legado', Object.freeze({ id: 'legado', name: 'Programa anterior', archived: true })],
  ]);
  const before = plain([...programs]);
  const state = Object.freeze({ programs });
  const ref = (input, id) => plain(ctx.siac43ProgramRef_(input, id));

  assert.deepEqual(ref(state, 'programa-a'), { sealedId: 'programa-a', publicId: 'programa-a' });
  assert.deepEqual(ref(state, 'programa-b'), { sealedId: 'programa-b', publicId: 'programa-b' });
  assert.deepEqual(ref(state, 'archivado'), { sealedId: 'archivado', publicId: 'archivado' });
  for (const absent of ['Programa homónimo', 'PROGRAMA-A', 'prog-fe7aa937d845b3bd0dead710', '', null]) {
    assert.equal(ref(state, absent), null);
  }

  const programAliases = new GasMap([['legado', 'archivado']]);
  const aliased = Object.freeze({ programs, programAliases });
  assert.deepEqual(ref(aliased, 'legado'), { sealedId: 'legado', publicId: 'archivado' });
  assert.deepEqual(plain([...programs]), before);
  assert.deepEqual(plain([...programAliases]), [['legado', 'archivado']]);
  assert.equal(state.programAliases, undefined);
});

test('A.1a rechaza aliases encadenados, cíclicos, autorreferentes o con IDs ausentes', () => {
  const { ctx } = createGovProgramsHarness();
  const GasMap = vm.runInContext('Map', ctx);
  const programs = new GasMap(['a', 'b', 'c'].map(id => [id, { id, name: `Programa ${id}` }]));
  const scenarios = [
    { id: 'a', aliases: [['a', 'b'], ['b', 'c']], label: 'cadena' },
    { id: 'a', aliases: [['a', 'b'], ['b', 'a']], label: 'ciclo' },
    { id: 'a', aliases: [['a', 'a']], label: 'autorreferencia' },
    { id: 'ausente', aliases: [['ausente', 'b']], label: 'origen ausente' },
    { id: 'a', aliases: [['a', 'ausente']], label: 'destino ausente' },
  ];
  const before = plain([...programs]);
  for (const { id, aliases, label } of scenarios) {
    const programAliases = new GasMap(aliases);
    const state = Object.freeze({ programs, programAliases });
    assert.equal(ctx.siac43ProgramRef_(state, id), null, label);
    assert.deepEqual(plain([...programAliases]), aliases, label);
  }
  assert.deepEqual(plain([...programs]), before);
});

test('Contención: el dueño autenticado recibe INVALID_STATE sin aplicar el lote libre anterior', () => {
  const h = createGovProgramsHarness();
  const founder = h.bootstrapFounder();
  const programId = 'programa-fixture-contencion';
  h.appendJournalEvent({
    v: 1,
    id: uuid(8800),
    at: '2026-11-19T10:00:00.000Z',
    actor: { email: 'legacy.coord@actors.siac.invalid', role: 'coordinator' },
    action: 'createProgram',
    data: { id: programId, name: 'Programa sintético de contención' },
  });
  const users = h.rpcOk('siac43UsersList', {}, founder.token);
  assert.equal(users.ownerAdminId, founder.principalId);
  assert.equal(users.isOwnerAdmin, true);
  const view = () => h.rpcOk('list', {}, founder.token);
  const beforeView = view();
  assert.ok(beforeView.programs.some(p => p.id === programId));
  const beforeEvents = readProgramJournal(h);
  const beforeStorage = plain({ sheets: h.state.sheets, metadata: h.state.metadata });

  const action = 'siac43ReconcileCatalog';
  const payload = { operationId: uuid(8801), archiveProgramIds: [programId] };
  const denied = h.rpc(action, payload, founder.token);
  assert.equal(denied.ok, false, 'el dueño no puede ejecutar el lote libre anterior');
  assert.equal(denied.error.code, 'INVALID_STATE');
  assert.match(denied.error.message, /conciliación.*suspendida/i);
  assert.deepEqual(h.rpc(action, {}, founder.token), denied, 'el lote no se interpreta antes de denegarlo');
  assert.deepEqual(readProgramJournal(h), beforeEvents);
  assert.deepEqual(plain({ sheets: h.state.sheets, metadata: h.state.metadata }), beforeStorage);
  assert.deepEqual(view(), beforeView);
});

test('Contención: un admin legado sin dueño designado no recibe el estado reservado al dueño', () => {
  const h = createGovProgramsHarness();
  const token = h.bootstrapLegacyAdmin();
  const users = h.rpcOk('siac43UsersList', {}, token);
  assert.equal(users.ownerAdminId, null);
  assert.equal(users.isOwnerAdmin, false);
  const beforeEvents = readProgramJournal(h);
  const denied = h.rpc('siac43ReconcileCatalog', { operationId: uuid(8802) }, token);
  assert.deepEqual(denied, { ok: false, error: {
    code: 'FORBIDDEN', message: 'Solo el administrador principal puede conciliar el catálogo institucional.',
  } });
  assert.deepEqual(readProgramJournal(h), beforeEvents);
});

test('1) Lectura de conciliación v3 sellada, sin reintento público', () => {
  const h = createGovProgramsHarness();
  const founder = h.bootstrapFounder();

  // Simular diario legado existente con Fila 1 v:1 createProgram UUID legado + programa sintético + informes
  const altaTemplate = plain(h.ctx.siacCatalog_()).find(t => t.id === 'alta-2025');
  const legacyActor = { email: 'legacy.coord@actors.siac.invalid', role: 'coordinator' };
  const legacyIngId = 'legacy-ing-uuid';
  const canonicalIngId = 'prog-fe7aa937d845b3bd0dead710';
  const syntheticProgId = 'prog-sintetico-demo';
  const legacyReportId = uuid(9001);
  const syntheticReportId = uuid(9002);

  h.appendJournalEvent({
    v: 1,
    id: uuid(8901),
    at: '2026-11-19T10:00:00.000Z',
    actor: legacyActor,
    action: 'createProgram',
    data: { id: legacyIngId, name: 'Ingeniería de Sistemas' },
  });
  h.appendJournalEvent({
    v: 1,
    id: uuid(8902),
    at: '2026-11-19T10:01:00.000Z',
    actor: legacyActor,
    action: 'createProgram',
    data: { id: syntheticProgId, name: 'Programa Sintético Demo' },
  });
  h.appendJournalEvent({
    v: 1,
    id: uuid(8903),
    at: '2026-11-19T10:02:00.000Z',
    actor: legacyActor,
    action: 'createReport',
    data: {
      report: {
        id: legacyReportId,
        programId: legacyIngId,
        macrostructureId: 'alta-2025',
        title: 'Informe Legado Ingeniería 2025',
        period: '2025-2',
        reportYear: 2025,
      },
      macrostructureTitle: altaTemplate.title,
      nodes: altaTemplate.nodes.map(({ id, parentId, title, kind, guidance }) => ({
        id, parentId, title, kind, ...(guidance === undefined ? {} : { guidance }),
      })),
    },
  });
  h.appendJournalEvent({
    v: 1,
    id: uuid(8904),
    at: '2026-11-19T10:03:00.000Z',
    actor: legacyActor,
    action: 'createReport',
    data: {
      report: {
        id: syntheticReportId,
        programId: syntheticProgId,
        macrostructureId: 'alta-2025',
        title: 'Informe Sintético Demo',
        period: '2026-1',
        reportYear: 2026,
      },
      macrostructureTitle: altaTemplate.title,
      nodes: altaTemplate.nodes.map(({ id, parentId, title, kind, guidance }) => ({
        id, parentId, title, kind, ...(guidance === undefined ? {} : { guidance }),
      })),
    },
  });

  // Invitar admin delegado, coordinadora legada sobre legacyIngId, y autor
  const admin2Inv = h.rpcOk('siac43UserInvite', {
    requestId: 'rec-adm2',
    email: 'admin.delegado@gmail.com',
    fullName: 'Admin Delegado',
    areaId: 'PLA',
    grants: [{ role: 'admin' }],
  }, founder.token);
  const coordLegInv = h.rpcOk('siac43UserInvite', {
    requestId: 'rec-coord-leg',
    email: 'coord.legada@gmail.com',
    fullName: 'Coordinadora Legada',
    areaId: 'D ING',
    grants: [{ role: 'coordination', programId: legacyIngId }],
  }, founder.token);
  const authInv = h.rpcOk('siac43UserInvite', {
    requestId: 'rec-auth',
    email: 'autor.rec@gmail.com',
    fullName: 'Autor Rec',
    areaId: 'DIR',
    grants: [{ role: 'author', programId: legacyIngId, reportId: legacyReportId, sectionId: 'p868' }],
  }, founder.token);
  assert.ok(admin2Inv.principalId && coordLegInv.principalId && authInv.principalId);

  const admin2Tok = h.loginDirect('admin.delegado@gmail.com', 'sub-adm2').session;
  const coordLegTok = h.loginDirect('coord.legada@gmail.com', 'sub-coord-leg').session;
  const authTok = h.loginDirect('autor.rec@gmail.com', 'sub-auth-rec').session;

  // Modificar Aspecto 1 oficial y crear aspecto sintético en Matriz para probar limpieza
  const m0 = h.rpcOk('siac43ModelGet', {}, founder.token);
  const mUpd = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(8910),
    expectedModelRevision: m0.revision,
    targetLayer: 'macro',
    mutationAction: 'macroAspectUpdate',
    macrostructureId: 'alta-2025',
    nodeId: 'p871-aspecto-1',
    title: 'Aspecto 1 editado prueba temporal',
    guidance: 'Orientación de prueba',
  }, founder.token);
  const mCustom = h.rpcOk('siac43ModelMutate', {
    operationId: uuid(8911),
    expectedModelRevision: mUpd.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectCreate',
    characteristicCode: 'CH-01',
    text: 'Aspecto sintético de prueba para archivar',
  }, founder.token);

  // Snapshot del comando normalizado v3: no se deriva del catálogo vivo ni usa el validador del gateway.
  const faculties = {
    'fac-admin': 'Ciencias administrativas, económicas y contables',
    'fac-ing': 'Ingeniería',
    'fac-der': 'Derecho',
    'fac-psi': 'Psicología',
  };
  const officialPrograms = [
    ['prog-8f833498bea828af2835c8c1', 'Administración de Empresas', 'administracion de empresas', 'pregrado', 'fac-admin'],
    ['prog-26676321e9f11dfa6b2a5d75', 'Comercio Internacional', 'comercio internacional', 'pregrado', 'fac-admin'],
    ['prog-de7044f3214f3a659b9e0d76', 'Contaduría Pública', 'contaduria publica', 'pregrado', 'fac-admin'],
    ['prog-6b6356ca79412960ec08f8d4', 'Ingeniería Ambiental', 'ingenieria ambiental', 'pregrado', 'fac-ing'],
    ['prog-fe7aa937d845b3bd0dead710', 'Ingeniería de Sistemas', 'ingenieria de sistemas', 'pregrado', 'fac-ing'],
    ['prog-8e412ded7b2a215eb9aa99de', 'Ingeniería Industrial', 'ingenieria industrial', 'pregrado', 'fac-ing'],
    ['prog-8b25dc9a2fe36235ac83091d', 'Ciencia Política', 'ciencia politica', 'pregrado', 'fac-der'],
    ['prog-bf11f5652fbf62ba920488ea', 'Derecho', 'derecho', 'pregrado', 'fac-der'],
    ['prog-c2b78c90f214c5ec2b2cac23', 'Psicología', 'psicologia', 'pregrado', 'fac-psi'],
    ['prog-8d0a583f448a6caf2afdb35a', 'Especialización en Derecho Constitucional', 'especializacion en derecho constitucional', 'posgrado', 'fac-der'],
    ['prog-b2bb0aeb2e61d0550f2ef83a', 'Especialización en Derecho Disciplinario', 'especializacion en derecho disciplinario', 'posgrado', 'fac-der'],
    ['prog-bad4d42f677dbea9ba0518cc', 'Maestría en Derechos Humanos y Gobernanza', 'maestria en derechos humanos y gobernanza', 'posgrado', 'fac-der'],
    ['prog-8e9973de0ee0a51a2dd74f4d', 'Especialización en Finanzas Corporativas y Riesgos Financieros', 'especializacion en finanzas corporativas y riesgos financieros', 'posgrado', 'fac-admin'],
    ['prog-35daf38023b79526e163d6ee', 'Especialización en Gerencia de Impuestos', 'especializacion en gerencia de impuestos', 'posgrado', 'fac-admin'],
    ['prog-e37f7de04d2c30fcfb3eb739', 'Especialización en Gerencia de Servicios de Salud', 'especializacion en gerencia de servicios de salud', 'posgrado', 'fac-admin'],
    ['prog-a3ba31934680c1e9661ef180', 'Especialización en Gestión de la Seguridad y Salud en el Trabajo', 'especializacion en gestion de la seguridad y salud en el trabajo', 'posgrado', 'fac-admin'],
    ['prog-cf3839f88e49b68bd6ed8016', 'Especialización en Turismo para el Desarrollo del Territorio', 'especializacion en turismo para el desarrollo del territorio', 'posgrado', 'fac-admin'],
    ['prog-8aab32698d31191fffb02dcd', 'Especialización en Revisoría Fiscal y Auditoría Integral', 'especializacion en revisoria fiscal y auditoria integral', 'posgrado', 'fac-admin'],
    ['prog-2dd336cd5bdacc0c71a51519', 'Especialización en Seguridad de la Información', 'especializacion en seguridad de la informacion', 'posgrado', 'fac-ing'],
    ['prog-19d190037ffdd12464f07bbd', 'Especialización en Ciberseguridad', 'especializacion en ciberseguridad', 'posgrado', 'fac-ing'],
    ['prog-cb30a28c92eb808bada73552', 'Maestría en Acompañamiento Psicosocial', 'maestria en acompanamiento psicosocial', 'posgrado', 'fac-psi'],
    ['prog-cea59449511e03dcc08dde92', 'Maestría en Psicología de la Salud', 'maestria en psicologia de la salud', 'posgrado', 'fac-psi'],
  ].map(([id, name, normalizedKey, levelId, facultyId]) => ({
    id, name, normalizedKey, levelId, levelName: levelId === 'pregrado' ? 'Pregrado' : 'Posgrado',
    facultyId, facultyName: faculties[facultyId], origin: 'official',
  }));
  const command = {
    operationId: uuid(8920),
    programAliases: [{ legacyId: legacyIngId, canonicalId: canonicalIngId }],
    officialPrograms,
    archiveProgramIds: [syntheticProgId],
    archiveReportIds: [syntheticReportId],
    archiveModelItems: [{ targetLayer: 'matrix', targetId: mCustom.aspectCode }],
    restoreOfficialModelItems: [{ targetLayer: 'macro', macrostructureId: 'alta-2025', targetId: 'p871-aspecto-1' }],
  };

  const before = readProgramJournal(h);
  const action = 'siac43ReconcileCatalog';
  for (const token of [authTok, coordLegTok]) {
    for (const payload of [command, {}]) {
      assert.deepEqual(h.rpc(action, payload, token), { ok: false, error: {
        code: 'NOT_FOUND', message: 'No se encontró el recurso solicitado.',
      } });
    }
  }
  const adm2Denied = h.rpc(action, command, admin2Tok);
  assert.deepEqual(adm2Denied, { ok: false, error: {
    code: 'FORBIDDEN', message: 'Solo el administrador principal puede conciliar el catálogo institucional.',
  } });
  assert.deepEqual(h.rpc(action, {}, admin2Tok), adm2Denied);
  for (const token of [undefined, digest('sesion-inexistente')]) {
    const denied = h.rpc(action, command, token);
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'UNAUTHENTICATED');
  }
  assert.deepEqual(readProgramJournal(h), before);

  // Precargar el fixture en el diario simulado (con sello V4), no llamar la RPC de escritura.
  const actor = before.find(event => event.data?.command?.operationId === uuid(8911)).actor;
  const sealedFixture = {
    v: 3,
    id: uuid(8921),
    at: new Date(h.state.now).toISOString(),
    actor,
    action,
    data: { command },
  };
  h.appendJournalEvent(sealedFixture);
  const sealedEvents = readProgramJournal(h);
  assert.deepEqual(sealedEvents, [...before, sealedFixture]);
  const sealedCreate = sealedEvents.find(event =>
    event.v === 1 && event.action === 'createReport' && event.data.report.id === legacyReportId);
  assert.equal(sealedCreate.data.report.programId, legacyIngId, 'el alta sellada conserva el ID legado');

  // Verificar exactamente 22 programas activos y 1 sola Ingeniería de Sistemas en todas las vistas
  const wsFounder = h.rpcOk('siac43MyWorkspace', {}, founder.token);
  const listFounder = h.rpcOk('list', {}, founder.token);
  const planFounder = h.rpcOk('siac42PlanningReports', {}, founder.token);

  assert.equal(wsFounder.catalog.programs.length, 22);
  assert.equal(wsFounder.institutionalPrograms.length, 22);
  assert.equal(wsFounder.institutionalPrograms.filter(p => p.inJournal).length, 22);
  assert.equal(listFounder.programs.length, 22);
  assert.equal(planFounder.programs.length, 22);

  for (const collection of [wsFounder.catalog.programs, wsFounder.institutionalPrograms, listFounder.programs, planFounder.programs]) {
    const ingMatches = collection.filter(p => /ingenier[íi]a\s+de\s+sistemas/i.test(p.name));
    assert.equal(ingMatches.length, 1, 'Solo debe existir una Ingeniería de Sistemas');
    assert.equal(ingMatches[0].id, 'prog-fe7aa937d845b3bd0dead710');
  }
  const canonicalIng = wsFounder.institutionalPrograms.find(p => p.id === 'prog-fe7aa937d845b3bd0dead710');
  assert.equal(canonicalIng.levelName, 'Pregrado');
  assert.equal(canonicalIng.facultyName, 'Ingeniería');

  // Elementos archivados desaparecen de vistas activas
  assert.equal(listFounder.programs.some(p => p.id === syntheticProgId), false);
  assert.equal(listFounder.reports.some(r => r.id === syntheticReportId), false);
  assert.equal(planFounder.reports.some(r => r.id === syntheticReportId), false);
  assert.equal(wsFounder.catalog.matrix.aspects.some(a => a.code === mCustom.aspectCode), false);
  const modelAfter = h.rpcOk('siac43ModelGet', {}, founder.token);
  assert.equal(modelAfter.matrix.aspects.some(a => a.code === mCustom.aspectCode), false);
  const asp1Node = modelAfter.macrostructures.find(m => m.id === 'alta-2025').nodes.find(n => n.id === 'p871-aspecto-1');
  assert.equal(asp1Node.title, 'Aspecto 1');
  assert.equal(asp1Node.customized, false);

  // Informe legado y grant legado siguen accesibles bajo prog-fe7aa937d845b3bd0dead710
  const coordList = h.rpcOk('list', {}, coordLegTok);
  assert.ok(coordList.reports.some(r => r.id === legacyReportId && r.programId === 'prog-fe7aa937d845b3bd0dead710'));
  assert.ok(coordList.programs.some(p => p.id === 'prog-fe7aa937d845b3bd0dead710' && p.canCreateReport === true));
  const legacyView = h.rpcOk('getReport', { reportId: legacyReportId }, coordLegTok);
  assert.equal(legacyView.report.id, legacyReportId);
  assert.equal(legacyView.report.programId, 'prog-fe7aa937d845b3bd0dead710');
  assert.deepEqual(readProgramJournal(h), sealedEvents, 'las lecturas no vuelven a sellar el evento');
  const newRepOnCanonical = h.rpcOk('createReport', {
    programId: 'prog-fe7aa937d845b3bd0dead710',
    macrostructureId: 'alta-2025',
    title: 'Nuevo Informe Post Conciliación',
    period: '2026-2',
    reportYear: 2026,
  }, coordLegTok);
  assert.equal(newRepOnCanonical.programId, 'prog-fe7aa937d845b3bd0dead710');

  // Otra VM lee el mismo diario sin emitir otro evento v3.
  const beforeReload = readProgramJournal(h);
  const h2 = h.reloadVm();
  const founder2 = h2.loginDirect(founder.email, 'sub-founder-1');
  const storage = () => plain({ sheets: h2.state.sheets, metadata: h2.state.metadata, props: [...h2.props] });
  const beforeRetry = storage();
  const retry = h2.rpc(action, command, founder2.session);
  assert.deepEqual(retry, { ok: false, error: {
    code: 'INVALID_STATE',
    message: 'La conciliación del catálogo institucional está suspendida y no admite nuevas operaciones.',
  } }, 'la operación sellada no habilita un acuse en el gateway antiguo');
  assert.deepEqual(storage(), beforeRetry);
  const wsReloaded = h2.rpcOk('siac43MyWorkspace', {}, founder2.session);
  assert.equal(wsReloaded.institutionalPrograms.length, 22);
  const publicReport = h2.rpcOk('getReport', { reportId: legacyReportId }, coordLegTok).report;
  assert.equal(publicReport.id, legacyReportId);
  assert.equal(publicReport.programId, canonicalIngId);
  const reloadedEvents = readProgramJournal(h2);
  assert.deepEqual(reloadedEvents, beforeReload);
  const replayed = h2.ctx.siacReplay_(reloadedEvents);
  const materialized = replayed.reports.get(legacyReportId).report;
  assert.equal(materialized.programId, canonicalIngId, 'el proyector v3 actual materializa el ID canónico');
  assert.equal(materialized.legacyProgramId, legacyIngId);
  assert.deepEqual(plain(h2.ctx.siac43ProgramRef_(replayed, sealedCreate.data.report.programId)), {
    sealedId: legacyIngId,
    publicId: canonicalIngId,
  });
});

test('A.0 syncPrograms instala el ID oficial ausente pese al homónimo legado y no vuelve a anexarlo', () => {
  const h = createGovProgramsHarness();
  const founder = h.bootstrapFounder();
  const officialId = 'prog-fe7aa937d845b3bd0dead710';
  const legacy = { id: 'legacy-ing-uuid-only', name: 'Ingeniería de Sistemas' };
  h.appendJournalEvent({
    v: 1,
    id: uuid(8990),
    at: '2026-11-19T10:00:00.000Z',
    actor: { email: 'legacy.coord@actors.siac.invalid', role: 'coordinator' },
    action: 'createProgram',
    data: legacy,
  });
  const before = readProgramJournal(h);
  assert.equal(h.rpcOk('list', {}, founder.token).programs.some(p => p.id === officialId), false);
  assert.deepEqual(h.rpcOk('syncPrograms', {}, founder.token), { added: 22, existing: 0 });
  const installed = readProgramJournal(h);
  assert.deepEqual(installed.slice(0, -1), before);
  const { v, action, data } = installed.at(-1);
  assert.equal(v, 1);
  assert.equal(action, 'syncPrograms');
  assert.deepEqual(Object.keys(data), ['programs']);
  assert.equal(data.programs.length, 22);
  assert.ok(data.programs.every(p => Object.keys(p).sort().join(',') === 'id,name'), 'formato histórico de fila v1');
  assert.deepEqual(data.programs.find(p => p.id === officialId), { id: officialId, name: legacy.name });

  const reloaded = h.reloadVm();
  const programs = reloaded.rpcOk('list', {}, founder.token).programs;
  assert.ok(programs.some(p => p.id === legacy.id && p.name === legacy.name));
  assert.ok(programs.some(p => p.id === officialId && p.name === legacy.name));
  const workspace = reloaded.rpcOk('siac43MyWorkspace', {}, founder.token);
  assert.ok(workspace.institutionalPrograms.some(p => p.id === officialId && p.inJournal === true));
  assert.deepEqual(reloaded.rpcOk('syncPrograms', {}, founder.token), { added: 0, existing: 22 });
  assert.deepEqual(readProgramJournal(reloaded), installed);
});

test('A.0 syncPrograms reconoce un ID oficial archivado por doble autorización, sin restaurarlo tras recargar', () => {
  const h = createGovProgramsHarness();
  const founder = h.bootstrapFounder();
  const approver = bindProgramAdmin(h, founder, 'archivo43');
  const programId = 'prog-fe7aa937d845b3bd0dead710';
  const reason = 'Archivo de programa oficial en el diario sintético.';
  h.rpcOk('syncPrograms', {}, founder.token);
  h.rpcOk('siac43ProgramApproversSet', {
    operationId: uuid(8991), principalIds: [founder.principalId, approver.principalId],
  }, founder.token);
  const update = h.rpcOk('siac43ProgramRequestCreate', {
    operationId: uuid(8992), kind: 'update', programId,
    levelId: 'pregrado', facultyId: 'fac-ing', code: 'FICHA-PRUEBA-43',
  }, founder.token);
  const approve = (operationId, requestId) => h.rpcOk('siac43ProgramRequestDecide', {
    operationId, requestId, decision: 'aprobada',
  }, approver.token);
  assert.equal(approve(uuid(8993), update.requestId).resultingProgramId, programId);
  const workspace = harness => harness.rpcOk('siac43MyWorkspace', {}, founder.token);
  assert.equal(workspace(h).institutionalPrograms.find(p => p.id === programId).code, 'FICHA-PRUEBA-43');

  const archive = h.rpcOk('siac43ProgramRequestCreate', {
    operationId: uuid(8994), kind: 'archive', programId, reason,
  }, founder.token);
  assert.equal(archive.status, 'pendiente_autorizacion');
  assert.equal(approve(uuid(8995), archive.requestId).resultingProgramId, programId);
  const reloaded = h.reloadVm();
  const before = workspace(reloaded);
  assert.equal(before.archivedPrograms.find(p => p.id === programId).archiveReason, reason);
  assert.equal(before.institutionalPrograms.some(p => p.id === programId), false);
  const events = readProgramJournal(reloaded);
  const sheets = plain(reloaded.state.sheets);
  const serial = reloaded.state.serial;

  assert.deepEqual(reloaded.rpcOk('syncPrograms', {}, founder.token), { added: 0, existing: 22 });
  assert.equal(reloaded.state.serial, serial, 'no se prepara siquiera un evento nuevo');
  assert.deepEqual(readProgramJournal(reloaded), events);
  assert.deepEqual(reloaded.state.sheets, sheets);
  const after = workspace(reloaded);
  assert.deepEqual(after.archivedPrograms, before.archivedPrograms);
  assert.deepEqual(after.institutionalPrograms, before.institutionalPrograms);
});

test('A.0 syncPrograms conserva el conflicto de ID ocupado sin aplicar el resto del lote', () => {
  const h = createGovProgramsHarness();
  const founder = h.bootstrapFounder();
  const occupied = { id: 'prog-cea59449511e03dcc08dde92', name: 'Programa sintético distinto', code: 'OTRO-43' };
  h.appendJournalEvent({
    v: 1,
    id: uuid(8996),
    at: '2026-11-19T10:00:00.000Z',
    actor: { email: 'legacy.coord@actors.siac.invalid', role: 'coordinator' },
    action: 'createProgram',
    data: occupied,
  });
  const view = () => h.rpcOk('list', {}, founder.token).programs;
  const before = view();
  assert.equal(before.length, 1);
  assert.equal(before[0].name, occupied.name);
  const events = readProgramJournal(h);
  const denied = h.rpc('syncPrograms', {}, founder.token);
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'CONFLICT');
  assert.deepEqual(readProgramJournal(h), events);
  assert.deepEqual(view(), before);
});

test('A.0 syncPrograms valida la semilla entera antes de anexar un lote v1', () => {
  const h = createGovProgramsHarness();
  const founder = h.bootstrapFounder();
  const valid = plain(h.ctx.siacProgramSeed_());
  h.ctx.siacProgramSeed_ = () => [...valid, { id: 'semilla-malformada', name: '' }];
  const events = readProgramJournal(h);
  const serial = h.state.serial;

  const denied = h.rpc('syncPrograms', {}, founder.token);
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'INTERNAL');
  assert.equal(h.state.serial, serial);
  assert.deepEqual(readProgramJournal(h), events);
});

test('2) Doble autorización de Planeación para programas (approvers, create/decide/resubmit, update/archive/restore, duplicados)', () => {
  const h = createGovProgramsHarness();
  const founder = h.bootstrapFounder();
  h.rpcOk('syncPrograms', {}, founder.token);

  const admin2Inv = h.rpcOk('siac43UserInvite', {
    requestId: 'gov-adm2',
    email: 'planeacion2@gmail.com',
    fullName: 'Planeación Dos',
    areaId: 'PLA',
    grants: [{ role: 'admin' }],
  }, founder.token);
  const readerInv = h.rpcOk('siac43UserInvite', {
    requestId: 'gov-reader',
    email: 'lector.gov@gmail.com',
    fullName: 'Lector Gov',
    areaId: 'DIR',
    grants: [{ role: 'reader', programId: 'prog-fe7aa937d845b3bd0dead710' }],
  }, founder.token);
  const admin2Tok = h.loginDirect('planeacion2@gmail.com', 'sub-pla2').session;
  const readerTok = h.loginDirect('lector.gov@gmail.com', 'sub-reader-gov').session;

  // Creación unilateral bloqueada en gateway
  assert.equal(h.rpc('createProgram', { name: 'Unilateral Legacy' }, founder.token).error.code, 'FORBIDDEN');
  assert.equal(h.rpc('siac43CreateProgram', {
    operationId: uuid(9101),
    name: 'Unilateral 43',
    levelId: 'posgrado',
    facultyId: 'fac-ing',
  }, founder.token).error.code, 'FORBIDDEN');

  // Solo owner_admin puede designar aprobadores
  assert.equal(h.rpc('siac43ProgramApproversSet', {
    operationId: uuid(9102),
    principalIds: [founder.principalId, admin2Inv.principalId],
  }, admin2Tok).error.code, 'FORBIDDEN');
  assert.equal(h.rpc('siac43ProgramApproversSet', {
    operationId: uuid(9103),
    principalIds: [founder.principalId, admin2Inv.principalId],
  }, readerTok).error.code, 'NOT_FOUND');

  // No permite designar usuario sin rol admin (nunca otorga admin implícitamente)
  const nonAdminApproverRes = h.rpc('siac43ProgramApproversSet', {
    operationId: uuid(9104),
    principalIds: [founder.principalId, readerInv.principalId],
  }, founder.token);
  assert.equal(nonAdminApproverRes.ok, false);
  assert.ok(['FORBIDDEN', 'INVALID_STATE'].includes(nonAdminApproverRes.error.code));

  // Con solo el solicitante designado, se registra la solicitud sin modificar el catálogo.
  h.rpcOk('siac43ProgramApproversSet', {
    operationId: uuid(9105),
    principalIds: [founder.principalId],
  }, founder.token);
  const createPayload = {
    operationId: uuid(9106),
    kind: 'create',
    name: 'Maestría en Ciencia de Datos',
    levelId: 'posgrado',
    facultyId: 'fac-ing',
    snies: '112233',
    reason: 'Creación aprobada por Consejo Académico',
  };
  const reqCreate = h.rpcOk('siac43ProgramRequestCreate', createPayload, founder.token);
  assert.equal(reqCreate.status, 'pendiente_autorizacion');
  assert.equal(reqCreate.approvalWarning.code, 'NO_ELIGIBLE_SECOND_APPROVER');
  assert.match(reqCreate.approvalWarning.message, /administrador principal.*designe/i);
  assert.deepEqual(h.rpcOk('siac43ProgramRequestCreate', createPayload, founder.token), { ...reqCreate, replayed: true });
  const { levelId: _createLevel, ...createWithoutLevel } = createPayload;
  assert.equal(h.rpc('siac43ProgramRequestCreate', createWithoutLevel, founder.token).error?.code, 'INVALID_INPUT',
    'un reintento de alta sigue exigiendo el nivel');
  assert.equal(h.rpc('siac43ProgramRequestCreate', {
    ...createPayload, operationId: uuid(9108),
  }, founder.token).error.code, 'CONFLICT', 'aún se verifica la unicidad con una solicitud pendiente');
  assert.equal(h.rpc('siac43ProgramRequestCreate', {
    ...createPayload, reason: 'otro motivo',
  }, founder.token).error.code, 'CONFLICT', 'se preserva la detección de conflictos de idempotencia');
  const wsBlocked = h.rpcOk('siac43MyWorkspace', { includeBundle: true }, founder.token);
  assert.equal(wsBlocked.institutionalPrograms.length, 22);
  assert.equal(wsBlocked.programGovernance.canRequestProgram, true);
  assert.deepEqual(wsBlocked.programGovernance.approvalWarning, reqCreate.approvalWarning);
  assert.deepEqual(wsBlocked.bundle.programGovernance, wsBlocked.programGovernance);
  assert.equal(wsBlocked.programGovernance.approverCount, 1);
  assert.equal(wsBlocked.programGovernance.requests.length, 1);
  assert.equal(wsBlocked.programGovernance.requests[0].status, 'pendiente_autorizacion');
  assert.equal(wsBlocked.programGovernance.requests[0].canDecide, false);
  assert.equal(wsBlocked.programGovernance.requests[0].canCancel, true);
  assert.deepEqual(wsBlocked.programGovernance.requests[0].approvalWarning, reqCreate.approvalWarning);
  const wsNotDesignated = h.rpcOk('siac43MyWorkspace', {}, admin2Tok);
  assert.equal(wsNotDesignated.programGovernance.requests[0].canDecide, false);
  assert.equal(wsNotDesignated.notifications.some(n => n.type === 'program_request_pending'), false);
  assert.equal(h.rpc('siac43ProgramRequestDecide', {
    operationId: uuid(9134), requestId: reqCreate.requestId, decision: 'aprobada',
  }, admin2Tok).error.code, 'FORBIDDEN', 'verificación y rol admin no sustituyen la designación');

  // Una designación explícita habilita la solicitud ya registrada sin volver a crearla.
  h.rpcOk('siac43ProgramApproversSet', {
    operationId: uuid(9107),
    principalIds: [founder.principalId, admin2Inv.principalId],
  }, founder.token);
  const hReloaded = h.reloadVm();
  assert.deepEqual(hReloaded.rpcOk('siac43ProgramRequestCreate', createPayload, founder.token), {
    ...reqCreate, replayed: true, approvalWarning: null,
  });
  assert.equal(h.rpcOk('siac43MyWorkspace', {}, founder.token).institutionalPrograms.length, 22);

  // 2.º aprobador recibe notificación program_request_pending
  const wsAdm2 = h.rpcOk('siac43MyWorkspace', {}, admin2Tok);
  assert.equal(wsAdm2.programGovernance.approvalWarning, null);
  assert.equal(wsAdm2.programGovernance.requests.length, 1);
  assert.equal(wsAdm2.programGovernance.requests[0].requestId, reqCreate.requestId);
  assert.equal(wsAdm2.programGovernance.requests[0].status, 'pendiente_autorizacion');
  assert.equal(wsAdm2.programGovernance.requests[0].canDecide, true);
  assert.equal(wsAdm2.programGovernance.requests[0].approvalWarning, null);
  assert.ok(wsAdm2.notifications.some(n => n.type === 'program_request_pending' && n.target.requestId === reqCreate.requestId));

  // Autoaprobación por solicitante 1 falla con FORBIDDEN
  const selfApprove = h.rpc('siac43ProgramRequestDecide', {
    operationId: uuid(9109),
    requestId: reqCreate.requestId,
    decision: 'aprobada',
    observation: 'Intento de autoaprobación',
  }, founder.token);
  assert.equal(selfApprove.ok, false);
  assert.equal(selfApprove.error.code, 'FORBIDDEN');

  // Aprobador 2 aprueba -> aparece en catálogo activo (23), solicitante recibe program_request_decided
  const decApprove = h.rpcOk('siac43ProgramRequestDecide', {
    operationId: uuid(9110),
    requestId: reqCreate.requestId,
    decision: 'aprobada',
    observation: 'Aprobado tras verificación SNIES.',
  }, admin2Tok);
  assert.equal(decApprove.status, 'aprobada');
  assert.ok(decApprove.resultingProgramId);

  const wsAfterApprove = h.rpcOk('siac43MyWorkspace', {}, founder.token);
  assert.equal(wsAfterApprove.institutionalPrograms.length, 23);
  assert.ok(wsAfterApprove.institutionalPrograms.some(p => p.id === decApprove.resultingProgramId && p.snies === '112233'));
  assert.ok(wsAfterApprove.notifications.some(n => n.type === 'program_request_decided' && n.target.requestId === reqCreate.requestId));

  // Segunda aprobación sobre la misma solicitud falla con INVALID_STATE
  const doubleApprove = h.rpc('siac43ProgramRequestDecide', {
    operationId: uuid(9111),
    requestId: reqCreate.requestId,
    decision: 'aprobada',
  }, admin2Tok);
  assert.equal(doubleApprove.ok, false);
  assert.equal(doubleApprove.error.code, 'INVALID_STATE');

  // Flujo requiere_ajustes -> siac43ProgramRequestResubmit -> aprobada
  const reqAdj = h.rpcOk('siac43ProgramRequestCreate', {
    operationId: uuid(9112),
    kind: 'create',
    name: 'Especialización en Analítica Empresarial',
    levelId: 'posgrado',
    facultyId: 'fac-admin',
  }, founder.token);
  assert.equal(reqAdj.approvalWarning, null);
  // requiere_ajustes exige observación >= 10 chars
  assert.equal(h.rpc('siac43ProgramRequestDecide', {
    operationId: uuid(9113),
    requestId: reqAdj.requestId,
    decision: 'requiere_ajustes',
    observation: 'Corta',
  }, admin2Tok).error.code, 'INVALID_INPUT');

  const decAdj = h.rpcOk('siac43ProgramRequestDecide', {
    operationId: uuid(9114),
    requestId: reqAdj.requestId,
    decision: 'requiere_ajustes',
    observation: 'Falta incluir el código SNIES vigente.',
  }, admin2Tok);
  assert.equal(decAdj.status, 'requiere_ajustes');

  const setOnlyRequester = operationId => h.rpcOk('siac43ProgramApproversSet', {
    operationId, principalIds: [founder.principalId],
  }, founder.token);
  setOnlyRequester(uuid(9135));
  const resubmitPayload = {
    operationId: uuid(9115),
    requestId: reqAdj.requestId,
    name: 'Especialización en Analítica Empresarial',
    levelId: 'posgrado',
    facultyId: 'fac-admin',
    snies: '113344',
  };
  const resub = h.rpcOk('siac43ProgramRequestResubmit', resubmitPayload, founder.token);
  assert.equal(resub.status, 'pendiente_autorizacion');
  assert.equal(resub.revision, 3);
  assert.deepEqual(resub.approvalWarning, reqCreate.approvalWarning);
  const wsResubBlocked = h.rpcOk('siac43MyWorkspace', {}, founder.token);
  const resubBlocked = wsResubBlocked.programGovernance.requests.find(r => r.requestId === reqAdj.requestId);
  assert.equal(resubBlocked.status, 'pendiente_autorizacion');
  assert.equal(resubBlocked.canResubmit, false);
  assert.deepEqual(resubBlocked.approvalWarning, resub.approvalWarning);
  assert.equal(wsResubBlocked.institutionalPrograms.some(p => p.snies === '113344'), false);
  assert.deepEqual(h.rpcOk('siac43ProgramRequestResubmit', resubmitPayload, founder.token), { ...resub, replayed: true });
  const { levelId: _resubmitLevel, ...resubmitWithoutLevel } = resubmitPayload;
  assert.equal(h.rpc('siac43ProgramRequestResubmit', resubmitWithoutLevel, founder.token).error?.code, 'INVALID_INPUT',
    'el replay del reenvío de alta sigue exigiendo el nivel');
  h.rpcOk('siac43ProgramApproversSet', {
    operationId: uuid(9136), principalIds: [founder.principalId, admin2Inv.principalId],
  }, founder.token);
  assert.deepEqual(hReloaded.rpcOk('siac43ProgramRequestResubmit', resubmitPayload, founder.token), {
    ...resub, replayed: true, approvalWarning: null,
  });
  const wsResubReady = h.rpcOk('siac43MyWorkspace', {}, admin2Tok);
  assert.equal(wsResubReady.programGovernance.requests.find(r => r.requestId === reqAdj.requestId).canDecide, true);
  assert.ok(wsResubReady.notifications.some(n => n.type === 'program_request_pending' && n.target.requestId === reqAdj.requestId));
  const decAdjApp = h.rpcOk('siac43ProgramRequestDecide', {
    operationId: uuid(9116),
    requestId: reqAdj.requestId,
    decision: 'aprobada',
  }, admin2Tok);
  assert.equal(decAdjApp.status, 'aprobada');
  setOnlyRequester(uuid(9137));
  assert.deepEqual(hReloaded.rpcOk('siac43ProgramRequestResubmit', resubmitPayload, founder.token), {
    ...resub, replayed: true, approvalWarning: null,
  }, 'el acuse histórico no cambia ni vuelve a advertir de una solicitud ya aprobada');
  assert.deepEqual(hReloaded.rpcOk('siac43ProgramRequestCreate', createPayload, founder.token), {
    ...reqCreate, replayed: true, approvalWarning: null,
  });
  h.rpcOk('siac43ProgramApproversSet', {
    operationId: uuid(9138), principalIds: [founder.principalId, admin2Inv.principalId],
  }, founder.token);

  // Flujo rechazada (observación >= 10 chars) y cancelada
  const reqRej = h.rpcOk('siac43ProgramRequestCreate', {
    operationId: uuid(9117),
    kind: 'create',
    name: 'Maestría Temporal Rechazo',
    levelId: 'posgrado',
    facultyId: 'fac-der',
  }, founder.token);
  assert.equal(h.rpc('siac43ProgramRequestDecide', {
    operationId: uuid(9118),
    requestId: reqRej.requestId,
    decision: 'rechazada',
    observation: 'No',
  }, admin2Tok).error.code, 'INVALID_INPUT');
  const decRej = h.rpcOk('siac43ProgramRequestDecide', {
    operationId: uuid(9119),
    requestId: reqRej.requestId,
    decision: 'rechazada',
    observation: 'No cuenta con aval de facultad.',
  }, admin2Tok);
  assert.equal(decRej.status, 'rechazada');

  const reqCanc = h.rpcOk('siac43ProgramRequestCreate', {
    operationId: uuid(9120),
    kind: 'create',
    name: 'Maestría Cancelada',
    levelId: 'posgrado',
    facultyId: 'fac-psi',
  }, founder.token);
  const decCanc = h.rpcOk('siac43ProgramRequestDecide', {
    operationId: uuid(9121),
    requestId: reqCanc.requestId,
    decision: 'cancelada',
    observation: 'Solicitud desistida por el proponente.',
  }, founder.token);
  assert.equal(decCanc.status, 'cancelada');

  // Crear informe sobre el programa aprobado y probar solicitud update (preserva programId e informes)
  const repOnCustom = h.rpcOk('createReport', {
    programId: decApprove.resultingProgramId,
    macrostructureId: 'alta-2025',
    title: 'Informe Ciencia de Datos 2026',
    period: '2026-2',
    reportYear: 2026,
  }, founder.token);

  const reqUpd = h.rpcOk('siac43ProgramRequestCreate', {
    operationId: uuid(9122),
    kind: 'update',
    programId: decApprove.resultingProgramId,
    name: 'Maestría en Ciencia de Datos Aplicada',
    levelId: 'posgrado',
    facultyId: 'fac-ing',
    snies: '112233',
    campus: 'Bogotá',
  }, founder.token);
  const decUpd = h.rpcOk('siac43ProgramRequestDecide', {
    operationId: uuid(9123),
    requestId: reqUpd.requestId,
    decision: 'aprobada',
  }, admin2Tok);
  assert.equal(decUpd.resultingProgramId, decApprove.resultingProgramId);
  const repViewAfterUpd = h.rpcOk('getReport', { reportId: repOnCustom.id }, founder.token);
  assert.equal(repViewAfterUpd.report.programId, decApprove.resultingProgramId);

  // Solicitud archive bloqueada CONFLICT mientras tenga informe no archivado
  const archiveBlocked = h.rpc('siac43ProgramRequestCreate', {
    operationId: uuid(9124),
    kind: 'archive',
    programId: decApprove.resultingProgramId,
    reason: 'Intento con informe activo',
  }, founder.token);
  assert.equal(archiveBlocked.ok, false);
  assert.equal(archiveBlocked.error.code, 'CONFLICT');

  // Archivar borrador del informe -> ahora sí permite archivar programa y luego restaurarlo
  h.rpcOk('siac43ReportArchive', {
    operationId: uuid(9125),
    reportId: repOnCustom.id,
    action: 'archive',
    reason: 'Borrador de prueba',
  }, founder.token);
  const reqArchProg = h.rpcOk('siac43ProgramRequestCreate', {
    operationId: uuid(9126),
    kind: 'archive',
    programId: decApprove.resultingProgramId,
    reason: 'Programa inactivo temporalmente',
  }, founder.token);
  h.rpcOk('siac43ProgramRequestDecide', {
    operationId: uuid(9127),
    requestId: reqArchProg.requestId,
    decision: 'aprobada',
  }, admin2Tok);
  assert.equal(
    h.rpcOk('siac43MyWorkspace', {}, founder.token).institutionalPrograms.some(p => p.id === decApprove.resultingProgramId),
    false
  );

  // Restore del programa archivado
  const reqRestProg = h.rpcOk('siac43ProgramRequestCreate', {
    operationId: uuid(9128),
    kind: 'restore',
    programId: decApprove.resultingProgramId,
    reason: 'Reactivación autorizada',
  }, founder.token);
  h.rpcOk('siac43ProgramRequestDecide', {
    operationId: uuid(9129),
    requestId: reqRestProg.requestId,
    decision: 'aprobada',
  }, admin2Tok);
  assert.equal(
    h.rpcOk('siac43MyWorkspace', {}, founder.token).institutionalPrograms.some(p => p.id === decApprove.resultingProgramId),
    true
  );

  // Duplicado exacto bloqueado incluso con confirmSimilar + justification
  const exactDup = h.rpc('siac43ProgramRequestCreate', {
    operationId: uuid(9130),
    kind: 'create',
    name: 'Ingenieria de Sistemas',
    levelId: 'pregrado',
    facultyId: 'fac-ing',
    confirmSimilar: true,
    justification: 'Justificación intentando duplicado exacto',
  }, founder.token);
  assert.equal(exactDup.ok, false);
  assert.equal(exactDup.error.code, 'CONFLICT');

  // Similar tipográfico sin confirmSimilar bloqueado, con confirmSimilar queda en pendiente_autorizacion hasta que 2.º aprobador decida
  const simNoConf = h.rpc('siac43ProgramRequestCreate', {
    operationId: uuid(9131),
    kind: 'create',
    name: 'Ingeniería en Sistemas',
    levelId: 'pregrado',
    facultyId: 'fac-ing',
  }, founder.token);
  assert.equal(simNoConf.ok, false);
  assert.equal(simNoConf.error.code, 'CONFLICT');

  const simWithConf = h.rpcOk('siac43ProgramRequestCreate', {
    operationId: uuid(9132),
    kind: 'create',
    name: 'Ingeniería en Sistemas',
    levelId: 'pregrado',
    facultyId: 'fac-ing',
    confirmSimilar: true,
    justification: 'Programa distinto en modalidad virtual con registro propio.',
  }, founder.token);
  assert.equal(simWithConf.status, 'pendiente_autorizacion');
  // Antes de la decisión del 2.º aprobador, NO existe en el catálogo activo
  assert.equal(
    h.rpcOk('siac43MyWorkspace', {}, founder.token).institutionalPrograms.some(p => p.name === 'Ingeniería en Sistemas'),
    false
  );
  // Aprobador 2 también puede rechazar la solicitud similar
  const decSimRej = h.rpcOk('siac43ProgramRequestDecide', {
    operationId: uuid(9133),
    requestId: simWithConf.requestId,
    decision: 'rechazada',
    observation: 'Corresponde al mismo programa de Ingeniería de Sistemas.',
  }, admin2Tok);
  assert.equal(decSimRej.status, 'rechazada');
});

for (const kind of ['update', 'archive', 'restore']) {
  test(`Programas: ${kind} permite crear y reenviar sin segundo aprobador, con recuperación`, () => {
    const h = createGovProgramsHarness();
    const founder = h.bootstrapFounder();
    h.rpcOk('syncPrograms', {}, founder.token);
    const programId = 'prog-fe7aa937d845b3bd0dead710';
    const second = h.rpcOk('siac43UserInvite', {
      requestId: 'gov-recovery-admin',
      email: 'recovery.admin@gmail.com',
      fullName: 'Planeación Recuperación',
      areaId: 'PLA',
      grants: [{ role: 'admin' }],
    }, founder.token);
    const secondTok = h.loginDirect('recovery.admin@gmail.com', 'sub-recovery-admin').session;
    const setApprovers = (n, principalIds) => h.rpcOk('siac43ProgramApproversSet', {
      operationId: uuid(n), principalIds,
    }, founder.token);
    const decide = (n, requestId, decision = 'aprobada', observation = '') => h.rpc('siac43ProgramRequestDecide', {
      operationId: uuid(n), requestId, decision, observation,
    }, secondTok);
    const workspace = () => h.rpcOk('siac43MyWorkspace', {}, founder.token);
    setApprovers(9401, [second.principalId]);
    if (kind === 'restore') {
      const setup = h.rpcOk('siac43ProgramRequestCreate', {
        operationId: uuid(9402), kind: 'archive', programId, reason: 'Archivo para la prueba de restauración.',
      }, founder.token);
      assert.equal(decide(9403, setup.requestId).ok, true);
    }
    const fields = kind === 'update'
      ? { name: 'Ingeniería de Sistemas Aplicada', levelId: 'pregrado', facultyId: 'fac-ing',
        confirmSimilar: true, justification: 'Nombre actualizado del mismo programa.' }
      : { reason: 'Motivo de la modificación del catálogo.' };
    setApprovers(9412, []);
    const before = workspace();
    const req = h.rpcOk('siac43ProgramRequestCreate', {
      operationId: uuid(9404), kind, programId, ...fields,
    }, founder.token);
    assert.equal(req.status, 'pendiente_autorizacion');
    assert.equal(req.approvalWarning.code, 'NO_ELIGIBLE_SECOND_APPROVER');
    const created = workspace();
    assert.deepEqual(created.institutionalPrograms, before.institutionalPrograms);
    assert.deepEqual(created.archivedPrograms, before.archivedPrograms);
    setApprovers(9413, [second.principalId]);
    assert.equal(decide(9405, req.requestId, 'requiere_ajustes', 'Ajustar la motivación de la solicitud.').ok, true);
    setApprovers(9406, []);
    assert.equal(workspace().programGovernance.requests.find(r => r.requestId === req.requestId).canResubmit, true);
    const resub = h.rpcOk('siac43ProgramRequestResubmit', {
      operationId: uuid(9407), requestId: req.requestId, ...fields, reason: 'Motivación complementada.',
    }, founder.token);
    assert.equal(resub.requestId, req.requestId);
    assert.equal(resub.status, 'pendiente_autorizacion');
    assert.equal(resub.revision, 3);
    assert.equal(resub.approvalWarning.code, 'NO_ELIGIBLE_SECOND_APPROVER');
    const blocked = workspace();
    assert.deepEqual(blocked.institutionalPrograms, before.institutionalPrograms);
    assert.deepEqual(blocked.archivedPrograms, before.archivedPrograms);
    assert.deepEqual(blocked.programGovernance.approvers, []);
    const blockedReq = blocked.programGovernance.requests.find(r => r.requestId === req.requestId);
    assert.deepEqual(blockedReq.approvalWarning, resub.approvalWarning);
    assert.equal(blockedReq.canDecide, false);
    setApprovers(9408, [second.principalId]);
    const ready = h.rpcOk('siac43MyWorkspace', {}, secondTok);
    assert.equal(ready.programGovernance.requests.find(r => r.requestId === req.requestId).canDecide, true);
    assert.ok(ready.notifications.some(n => n.type === 'program_request_pending' && n.target.requestId === req.requestId));
    if (kind === 'archive') {
      const report = h.rpcOk('createReport', {
        programId, macrostructureId: 'alta-2025', title: 'Informe posterior a la solicitud',
        period: '2026-2', reportYear: 2026,
      }, founder.token);
      assert.equal(decide(9409, req.requestId).error.code, 'CONFLICT', 'la decisión revalida informes activos');
      assert.equal(workspace().programGovernance.requests.find(r => r.requestId === req.requestId).status, 'pendiente_autorizacion');
      h.rpcOk('siac43ReportArchive', {
        operationId: uuid(9410), reportId: report.id, action: 'archive',
      }, founder.token);
    }
    const approved = decide(9411, req.requestId);
    assert.equal(approved.ok, true);
    assert.equal(approved.data.resultingProgramId, programId);
    const after = workspace();
    const program = after.institutionalPrograms.find(p => p.id === programId);
    if (kind === 'update') assert.equal(program.name, fields.name);
    else assert.equal(Boolean(program), kind === 'restore');
    assert.ok(after.notifications.some(n => n.type === 'program_request_decided' && n.target.requestId === req.requestId));
  });
}

for (const action of ['siac43ProgramRequestCreate', 'siac43ProgramRequestResubmit']) {
  test(`Programas: ${action} parcial reintenta contra el acuse de update, no el catálogo vivo`, () => {
    const h = createGovProgramsHarness();
    const founder = h.bootstrapFounder();
    const approver = bindProgramAdmin(h, founder, 'replay');
    const create = fields => h.rpcOk('siac43ProgramRequestCreate', fields, founder.token);
    const decide = (n, requestId, decision = 'aprobada', observation = '') => h.rpcOk('siac43ProgramRequestDecide', {
      operationId: uuid(n), requestId, decision, observation,
    }, approver.token);
    h.rpcOk('siac43ProgramApproversSet', {
      operationId: uuid(9500), principalIds: [approver.principalId],
    }, founder.token);
    const seed = create({
      operationId: uuid(9501), kind: 'create', name: 'Maestría en Robótica Aplicada',
      levelId: 'posgrado', facultyId: 'fac-ing', campus: 'Bogotá', code: 'ROBOT', snies: '557788',
    });
    const { resultingProgramId: programId } = decide(9502, seed.requestId);
    const partialUpdate = { operationId: uuid(9503), kind: 'update', programId, reason: 'Actualizar ficha inicial.' };
    let retryPayload = partialUpdate;
    if (action === 'siac43ProgramRequestResubmit') {
      const initial = create(partialUpdate);
      decide(9504, initial.requestId, 'requiere_ajustes', 'Precisar la motivación del cambio.');
      retryPayload = { operationId: uuid(9505), requestId: initial.requestId, reason: 'Motivación ampliada.' };
    }
    const saved = h.rpcOk(action, retryPayload, founder.token);
    const liveEdit = create({
      operationId: uuid(9506), kind: 'update', programId, name: 'Doctorado en Control Autónomo',
      levelId: 'pregrado', facultyId: 'fac-admin', campus: 'Medellín', code: 'CONAUT', snies: '589900',
    });
    decide(9507, liveEdit.requestId);
    h.rpcOk('siac43ProgramApproversSet', {
      operationId: uuid(9508), principalIds: [],
    }, founder.token);
    const reloaded = h.reloadVm();
    const before = readProgramJournal(reloaded);
    const catalog = reloaded.rpcOk('siac43MyWorkspace', {}, founder.token).institutionalPrograms;
    assert.equal(catalog.find(p => p.id === programId).campus, 'Medellín');
    const retry = reloaded.rpcOk(action, retryPayload, founder.token);
    assert.equal(retry.approvalWarning.code, 'NO_ELIGIBLE_SECOND_APPROVER');
    assert.deepEqual(retry, { ...saved, replayed: true, approvalWarning: retry.approvalWarning });
    assert.equal(reloaded.rpc(action, { ...retryPayload, campus: 'Medellín' }, founder.token).error.code, 'CONFLICT');
    assert.equal(reloaded.rpc(action, { ...retryPayload, confirmSimilar: 'true' }, founder.token).error.code, 'INVALID_INPUT');
    if (action === 'siac43ProgramRequestCreate') {
      assert.equal(reloaded.rpc(action, { ...retryPayload, kind: 'archive' }, founder.token).error.code, 'CONFLICT');
    } else {
      assert.equal(reloaded.rpc(action, { ...retryPayload, requestId: liveEdit.requestId }, founder.token).error.code, 'CONFLICT');
      assert.equal(reloaded.rpc(action, retryPayload, approver.token).error.code, 'FORBIDDEN');
    }
    assert.equal(reloaded.rpc(action, retryPayload, '').ok, false);
    assert.deepEqual(readProgramJournal(reloaded), before, 'reintento idéntico y conflicto no anexan eventos');

    const newUpdate = reloaded.rpcOk('siac43ProgramRequestCreate', {
      ...partialUpdate, operationId: uuid(9509),
    }, founder.token);
    const projected = reloaded.rpcOk('siac43MyWorkspace', {}, founder.token)
      .programGovernance.requests.find(r => r.requestId === newUpdate.requestId);
    assert.equal(projected.payload.name, 'Doctorado en Control Autónomo');
    assert.equal(projected.payload.campus, 'Medellín', 'una operación nueva sí usa el catálogo actual');
  });
}

test('Programas: una designación posterior a marcar todo como leído crea un aviso pendiente no leído', () => {
  const h = createGovProgramsHarness();
  const founder = h.bootstrapFounder();
  const approver = bindProgramAdmin(h, founder, 'late');
  const req = h.rpcOk('siac43ProgramRequestCreate', {
    operationId: uuid(9510), kind: 'create', name: 'Maestría en Geodesia Aplicada',
    levelId: 'posgrado', facultyId: 'fac-ing',
  }, founder.token);
  const recipientsNotice = (runtime, token) => runtime.rpcOk('siac43NotificationsList', {}, token)
    .notifications.find(n => n.type === 'program_request_pending' && n.target.requestId === req.requestId);
  h.state.now += 1000;
  const marked = h.rpcOk('siac43NotifyMarkAll', {}, approver.token);
  assert.equal(marked.notifications.some(n => n.target.requestId === req.requestId), false);
  h.state.now += 1000;
  const exposedAt = new Date(h.state.now).toISOString();
  h.rpcOk('siac43ProgramApproversSet', {
    operationId: uuid(9511), principalIds: [founder.principalId, approver.principalId],
  }, founder.token);
  const reloaded = h.reloadVm();
  const notice = recipientsNotice(reloaded, approver.token);
  assert.equal(notice.read, false);
  assert.equal(notice.createdAt, exposedAt);
  assert.equal(recipientsNotice(reloaded, founder.token), undefined, 'el solicitante no recibe su propio aviso');
});

test('Programas: cambios de lista preservan acuses continuos; reincorporación y reenvío emiten avisos nuevos', () => {
  const h = createGovProgramsHarness();
  const founder = h.bootstrapFounder();
  const first = bindProgramAdmin(h, founder, 'continuous');
  const second = bindProgramAdmin(h, founder, 'added');
  const set = (n, ids) => h.rpcOk('siac43ProgramApproversSet', {
    operationId: uuid(n), principalIds: ids,
  }, founder.token);
  set(9520, [first.principalId]);
  h.state.now += 1000;
  const createPayload = {
    operationId: uuid(9521), kind: 'create', name: 'Doctorado en Recursos Hídricos',
    levelId: 'posgrado', facultyId: 'fac-ing',
  };
  const req = h.rpcOk('siac43ProgramRequestCreate', createPayload, founder.token);
  const getNotice = (actor, runtime = h) => runtime.rpcOk('siac43NotificationsList', {}, actor.token)
    .notifications.find(n => n.type === 'program_request_pending' && n.target.requestId === req.requestId);
  const initial = getNotice(first);
  h.rpcOk('siac43NotifyAck', { dedupeKey: initial.dedupeKey }, first.token);
  assert.equal(getNotice(second), undefined, 'rol admin sin designación no recibe aviso');
  h.state.now += 1000;
  set(9522, [second.principalId, first.principalId]);
  assert.deepEqual(getNotice(first), { ...initial, read: true });
  const added = getNotice(second);
  assert.equal(added.read, false);
  h.rpcOk('siac43NotifyAck', { dedupeKey: added.dedupeKey }, second.token);
  h.state.now += 1000;
  set(9523, [second.principalId]);
  assert.equal(getNotice(first), undefined, 'retirar la designación oculta el aviso');
  h.rpcOk('siac43NotifyMarkAll', {}, first.token);
  h.state.now += 1000;
  const rejoinedAt = new Date(h.state.now).toISOString();
  set(9524, [first.principalId, second.principalId]);
  const reloaded = h.reloadVm();
  assert.deepEqual(getNotice(second, reloaded), { ...added, read: true });
  const rejoined = getNotice(first, reloaded);
  assert.notEqual(rejoined.dedupeKey, initial.dedupeKey);
  assert.equal(rejoined.read, false);
  assert.equal(rejoined.createdAt, rejoinedAt);
  h.rpcOk('siac43NotifyAck', { dedupeKey: rejoined.dedupeKey }, first.token);
  h.rpcOk('siac43ProgramRequestDecide', {
    operationId: uuid(9525), requestId: req.requestId,
    decision: 'requiere_ajustes', observation: 'Agregar un código SNIES para revisar.',
  }, second.token);
  assert.equal(getNotice(first), undefined);
  h.state.now += 1000;
  const resentAt = new Date(h.state.now).toISOString();
  const { kind, ...fields } = createPayload;
  const resubmit = { ...fields, operationId: uuid(9526), requestId: req.requestId, snies: '908112' };
  h.rpcOk('siac43ProgramRequestResubmit', resubmit, founder.token);
  const resent = getNotice(first);
  assert.notEqual(resent.dedupeKey, rejoined.dedupeKey);
  assert.equal(resent.read, false);
  assert.equal(resent.createdAt, resentAt);
  const beforeReplay = readProgramJournal(h);
  assert.equal(h.rpcOk('siac43ProgramRequestResubmit', resubmit, founder.token).replayed, true);
  assert.deepEqual(readProgramJournal(h), beforeReplay);
  assert.deepEqual(getNotice(first), resent);
});

for (const { label, earlierTenure, rejoined } of [
  { label: 'conserva el acuse legado en la primera exposición tardía', earlierTenure: false, rejoined: false },
  { label: 'conserva el acuse legado si el retiro fue anterior a la revisión', earlierTenure: true, rejoined: false },
  { label: 'no atribuye el acuse legado a una reincorporación de la misma revisión', earlierTenure: false, rejoined: true },
]) {
  test(`Programas: ${label} tras recargar`, () => {
    const h = createGovProgramsHarness();
    const founder = h.bootstrapFounder();
    const recipient = bindProgramAdmin(h, founder, 'legacyack');
    const other = bindProgramAdmin(h, founder, 'nolegacyack');
    const set = (n, principalIds) => {
      h.state.now += 1000;
      return h.rpcOk('siac43ProgramApproversSet', { operationId: uuid(n), principalIds }, founder.token);
    };
    if (earlierTenure) {
      set(9530, [recipient.principalId, other.principalId]);
    }
    const fields = { name: 'Especialización en Topografía', levelId: 'posgrado', facultyId: 'fac-ing' };
    const created = h.rpcOk('siac43ProgramRequestCreate', {
      operationId: uuid(9532), kind: 'create', ...fields,
    }, founder.token);
    const { requestId } = created;
    let { revision } = created;
    if (earlierTenure) {
      set(9531, [other.principalId]);
      h.rpcOk('siac43ProgramRequestDecide', {
        operationId: uuid(9537), requestId, decision: 'requiere_ajustes', observation: 'Precisar el código SNIES.',
      }, other.token);
      revision = h.rpcOk('siac43ProgramRequestResubmit', {
        operationId: uuid(9538), requestId, ...fields, snies: '775544',
      }, founder.token).revision;
    }
    const notice = (runtime, actor) => runtime.rpcOk('siac43NotificationsList', {}, actor.token)
      .notifications.find(n => n.type === 'program_request_pending' && n.target.requestId === requestId);
    assert.equal(notice(h, recipient), undefined);
    set(9533, [recipient.principalId, other.principalId]);
    const original = notice(h, recipient);
    assert.equal(original.read, false);

    // Fixture del acuse individual del candidato que exponía la clave sin sufijo.
    // Se siembra la fila v1 con el almacén real (HMAC), de un aviso visible al destinatario.
    const legacyKey = `prog-req-pend:${requestId}:rev:${revision}`;
    const legacyState = { v: 1, principalId: recipient.principalId, watermarkAt: null, readKeys: [legacyKey] };
    h.ctx.siacGmailRuntime_().notifyState.writeFor(recipient.principalId, legacyState);
    if (rejoined) {
      set(9534, [other.principalId]);
      assert.equal(notice(h, recipient), undefined);
      set(9535, [other.principalId, recipient.principalId]);
    } else {
      set(9536, [other.principalId, recipient.principalId]);
    }
    const reloaded = h.reloadVm();
    const projected = notice(reloaded, recipient);
    assert.equal(projected.read, !rejoined);
    if (rejoined) assert.notEqual(projected.dedupeKey, original.dedupeKey);
    else assert.equal(projected.dedupeKey, original.dedupeKey);
    assert.notEqual(projected.dedupeKey, legacyKey);
    assert.equal(notice(reloaded, other).read, false, 'el acuse pertenece solo a su destinatario');
    assert.equal(notice(reloaded, founder), undefined, 'el solicitante no recibe el aviso');
    assert.deepEqual(plain(reloaded.ctx.siacGmailRuntime_().notifyState.readFor(recipient.principalId)), legacyState,
      'la proyección no reescribe el estado sellado');

    reloaded.rpcOk('siac43NotifyAck', { dedupeKey: projected.dedupeKey }, recipient.token);
    assert.deepEqual(notice(reloaded.reloadVm(), recipient), { ...projected, read: true });
  });
}

test('3) Archivado y restauración protegida de informes (siac43ReportArchive)', () => {
  const h = createGovProgramsHarness();
  const founder = h.bootstrapFounder();
  h.rpcOk('syncPrograms', {}, founder.token);

  const ingId = 'prog-fe7aa937d845b3bd0dead710';
  const repDraft = h.rpcOk('createReport', {
    programId: ingId,
    macrostructureId: 'alta-2025',
    title: 'Borrador Archivable',
    period: '2026-2',
    reportYear: 2026,
  }, founder.token);
  const repLocked = h.rpcOk('createReport', {
    programId: ingId,
    macrostructureId: 'alta-2025',
    title: 'Informe En Revisión',
    period: '2026-2',
    reportYear: 2026,
  }, founder.token);

  const coordInv = h.rpcOk('siac43UserInvite', {
    requestId: 'arch-coord',
    email: 'coord.arch@gmail.com',
    fullName: 'Coord Arch',
    areaId: 'D ING',
    grants: [{ role: 'coordination', programId: ingId }],
  }, founder.token);
  h.rpcOk('siac43UserInvite', {
    requestId: 'arch-coord2',
    email: 'coord2.arch@gmail.com',
    fullName: 'Coord2 Arch',
    areaId: 'D ING',
    grants: [{ role: 'coordination', programId: ingId }],
  }, founder.token);
  const revInv = h.rpcOk('siac43UserInvite', {
    requestId: 'arch-rev',
    email: 'rev.arch@gmail.com',
    fullName: 'Revisor Arch',
    areaId: 'SAC',
    grants: [{ role: 'reviewer', programId: ingId, reportId: repLocked.id }],
  }, founder.token);
  const authInv = h.rpcOk('siac43UserInvite', {
    requestId: 'arch-auth',
    email: 'autor.arch@gmail.com',
    fullName: 'Autor Arch',
    areaId: 'DIR',
    grants: [{ role: 'author', programId: ingId, reportId: repLocked.id, sectionId: 'p868' }],
  }, founder.token);
  h.rpcOk('siac43UserInvite', {
    requestId: 'arch-app',
    email: 'app.arch@gmail.com',
    fullName: 'Aprobador Arch',
    areaId: 'PLA',
    grants: [{ role: 'approver', programId: ingId, reportId: repLocked.id }],
  }, founder.token);

  const coordTok = h.loginDirect('coord.arch@gmail.com', 'sub-coord-arch').session;
  const coord2Tok = h.loginDirect('coord2.arch@gmail.com', 'sub-coord2-arch').session;
  const authTok = h.loginDirect('autor.arch@gmail.com', 'sub-auth-arch').session;
  const revTok = h.loginDirect('rev.arch@gmail.com', 'sub-rev-arch').session;
  const appTok = h.loginDirect('app.arch@gmail.com', 'sub-app-arch').session;
  assert.ok(coordInv.principalId && coord2Tok && appTok);

  const wfLock = h.rpcOk('workflowActivate', {
    reportId: repLocked.id,
    reviewerId: revInv.principalId,
    operationId: uuid(9201),
  }, coordTok);
  const asg = h.rpcOk('siac43AssignMatrix', {
    reportId: repLocked.id,
    editionId: wfLock.editionId,
    expectedRevision: wfLock.revision,
    operationId: uuid(9202),
    assignments: [{ sectionId: 'p868', assignees: [authInv.principalId], dueDate: '2027-03-01', areaId: 'DIR', aspectIds: ['ASP-01'] }],
  }, founder.token);
  const saved = h.rpcOk('saveContent', {
    reportId: repLocked.id,
    editionId: wfLock.editionId,
    expectedRevision: asg.revision,
    operationId: uuid(9203),
    sectionId: 'p868',
    revision: 1,
    content: 'Contenido enviado a revisión.',
  }, authTok);
  const sentSec = h.rpcOk('siac43SectionDecision', {
    reportId: repLocked.id,
    editionId: wfLock.editionId,
    expectedRevision: saved.revision,
    operationId: uuid(9204),
    sectionId: 'p868',
    status: 'en_revision',
  }, authTok);

  // Bloquea archivar informe con sección en 'en_revision'
  assert.equal(h.rpc('siac43ReportArchive', {
    operationId: uuid(9205),
    reportId: repLocked.id,
    action: 'archive',
  }, founder.token).error.code, 'INVALID_STATE');

  // Aprobar sección y aprobar informe (Enviado/Validado/Aprobado) -> sigue bloqueado
  const appSec = h.rpcOk('siac43SectionDecision', {
    reportId: repLocked.id,
    editionId: wfLock.editionId,
    expectedRevision: sentSec.revision,
    operationId: uuid(9206),
    sectionId: 'p868',
    status: 'aprobado',
    observation: 'Aprobado.',
  }, revTok);
  assert.equal(h.rpc('siac43ReportArchive', {
    operationId: uuid(9207),
    reportId: repLocked.id,
    action: 'archive',
  }, founder.token).error.code, 'INVALID_STATE');

  const subEd = h.rpcOk('workflowTransition', {
    reportId: repLocked.id,
    editionId: wfLock.editionId,
    expectedRevision: appSec.revision,
    operationId: uuid(9208),
    transition: 'submit',
  }, coordTok);
  assert.equal(h.rpc('siac43ReportArchive', {
    operationId: uuid(9209),
    reportId: repLocked.id,
    action: 'archive',
  }, founder.token).error.code, 'INVALID_STATE');

  const valEd = h.rpcOk('workflowTransition', {
    reportId: repLocked.id,
    editionId: subEd.editionId,
    expectedRevision: subEd.revision,
    operationId: uuid(9217),
    transition: 'validate',
  }, revTok);
  assert.equal(h.rpc('siac43ReportArchive', {
    operationId: uuid(9218),
    reportId: repLocked.id,
    action: 'archive',
  }, founder.token).error.code, 'INVALID_STATE');

  const appEd = h.rpcOk('workflowTransition', {
    reportId: repLocked.id,
    editionId: valEd.editionId,
    expectedRevision: valEd.revision,
    operationId: uuid(9219),
    transition: 'approve',
  }, appTok);
  assert.equal(h.rpc('siac43ReportArchive', {
    operationId: uuid(9220),
    reportId: repLocked.id,
    action: 'archive',
  }, founder.token).error.code, 'INVALID_STATE');

  h.rpcOk('workflowTransition', {
    reportId: repLocked.id,
    editionId: appEd.editionId,
    expectedRevision: appEd.revision,
    operationId: uuid(9221),
    transition: 'consolidate',
  }, coord2Tok);
  assert.equal(h.rpc('siac43ReportArchive', {
    operationId: uuid(9222),
    reportId: repLocked.id,
    action: 'archive',
  }, founder.token).error.code, 'INVALID_STATE');

  // Archivar borrador limpio repDraft -> permitido
  const archRes = h.rpcOk('siac43ReportArchive', {
    operationId: uuid(9210),
    reportId: repDraft.id,
    action: 'archive',
    reason: 'Borrador duplicado de prueba',
  }, founder.token);
  assert.equal(archRes.archived, true);

  // Oculto de list, siac43MyWorkspace, siac42PlanningReports, draftTargets, notifications, y bloquea mutaciones
  assert.equal(h.rpcOk('list', {}, founder.token).reports.some(r => r.id === repDraft.id), false);
  const wsAfterArch = h.rpcOk('siac43MyWorkspace', {}, founder.token);
  assert.equal(wsAfterArch.summary.programs.some(p => p.reportId === repDraft.id), false);
  assert.ok(wsAfterArch.archivedReports.some(r => r.id === repDraft.id));
  assert.equal(h.rpcOk('siac42PlanningReports', {}, founder.token).reports.some(r => r.id === repDraft.id), false);
  assert.equal(h.rpcOk('siac43ModelGet', {}, founder.token).draftTargets.some(d => d.reportId === repDraft.id), false);
  assert.equal(h.rpc('getReport', { reportId: repDraft.id }, founder.token).error.code, 'NOT_FOUND');

  // Restaurar informe archivado
  const restRes = h.rpcOk('siac43ReportArchive', {
    operationId: uuid(9211),
    reportId: repDraft.id,
    action: 'restore',
  }, founder.token);
  assert.equal(restRes.archived, false);
  assert.equal(h.rpcOk('list', {}, founder.token).reports.some(r => r.id === repDraft.id), true);

  // Si su programa se archiva (tras archivar el informe), restore falla con CONFLICT
  const rep2 = h.rpcOk('createReport', {
    programId: 'prog-8b25dc9a2fe36235ac83091d', // Ciencia Política
    macrostructureId: 'alta-2025',
    title: 'Borrador Ciencia Política',
    period: '2026-2',
    reportYear: 2026,
  }, founder.token);
  h.rpcOk('siac43ReportArchive', {
    operationId: uuid(9212),
    reportId: rep2.id,
    action: 'archive',
  }, founder.token);
  const admin2Inv = h.rpcOk('siac43UserInvite', {
    requestId: 'arch-adm2',
    email: 'admin2.arch@gmail.com',
    fullName: 'Admin2 Arch',
    areaId: 'PLA',
    grants: [{ role: 'admin' }],
  }, founder.token);
  const admin2Tok = h.loginDirect('admin2.arch@gmail.com', 'sub-adm2-arch').session;
  h.rpcOk('siac43ProgramApproversSet', {
    operationId: uuid(9213),
    principalIds: [founder.principalId, admin2Inv.principalId],
  }, founder.token);
  const reqArchPol = h.rpcOk('siac43ProgramRequestCreate', {
    operationId: uuid(9214),
    kind: 'archive',
    programId: 'prog-8b25dc9a2fe36235ac83091d',
  }, founder.token);
  h.rpcOk('siac43ProgramRequestDecide', {
    operationId: uuid(9215),
    requestId: reqArchPol.requestId,
    decision: 'aprobada',
  }, admin2Tok);
  const restoreBlocked = h.rpc('siac43ReportArchive', {
    operationId: uuid(9216),
    reportId: rep2.id,
    action: 'restore',
  }, founder.token);
  assert.equal(restoreBlocked.ok, false);
  assert.equal(restoreBlocked.error.code, 'CONFLICT');
});

test('4) Identidades legibles sin @actors.siac.invalid e includeBundle en siac43MyWorkspace', () => {
  const h = createGovProgramsHarness();
  const founder = h.bootstrapFounder();
  h.rpcOk('syncPrograms', {}, founder.token);

  const ingId = 'prog-fe7aa937d845b3bd0dead710';
  const admin2Inv = h.rpcOk('siac43UserInvite', {
    requestId: 'id-adm2', email: 'adm2.id@gmail.com', fullName: 'Planeación Dos',
    areaId: 'PLA', grants: [{ role: 'admin' }],
  }, founder.token);
  const admin2Tok = h.loginDirect('adm2.id@gmail.com', 'sub-adm2-id').session;

  h.rpcOk('siac43ProgramApproversSet', {
    operationId: uuid(9301),
    principalIds: [founder.principalId, admin2Inv.principalId],
  }, founder.token);
  const reqProg = h.rpcOk('siac43ProgramRequestCreate', {
    operationId: uuid(9302),
    kind: 'create',
    name: 'Maestría en Innovación Educativa',
    levelId: 'posgrado',
    facultyId: 'fac-psi',
  }, founder.token);
  h.rpcOk('siac43ProgramRequestDecide', {
    operationId: uuid(9303),
    requestId: reqProg.requestId,
    decision: 'aprobada',
  }, admin2Tok);

  const m0 = h.rpcOk('siac43ModelGet', {}, founder.token);
  h.rpcOk('siac43ModelMutate', {
    operationId: uuid(9304),
    expectedModelRevision: m0.revision,
    targetLayer: 'matrix',
    mutationAction: 'matrixAspectUpdate',
    aspectCode: 'ASP-01',
    text: 'Texto ajustado para auditoría de identidades.',
    suggestedAssignees: [admin2Inv.principalId],
  }, founder.token);

  const rep = h.rpcOk('createReport', {
    programId: ingId,
    macrostructureId: 'alta-2025',
    title: 'Informe Identidades',
    period: '2026-2',
    reportYear: 2026,
  }, founder.token);
  const revInv = h.rpcOk('siac43UserInvite', {
    requestId: 'id-rev', email: 'rev.id@gmail.com', fullName: 'Revisor Identidad',
    areaId: 'SAC', grants: [{ role: 'reviewer', programId: ingId, reportId: rep.id }],
  }, founder.token);
  const authInv = h.rpcOk('siac43UserInvite', {
    requestId: 'id-auth', email: 'auth.id@gmail.com', fullName: 'Autora Identidad',
    areaId: 'DIR', grants: [{ role: 'author', programId: ingId, reportId: rep.id, sectionId: 'p868' }],
  }, founder.token);
  h.rpcOk('siac43UserInvite', {
    requestId: 'id-app', email: 'app.id@gmail.com', fullName: 'Aprobador Identidad',
    areaId: 'PLA', grants: [{ role: 'approver', programId: ingId, reportId: rep.id }],
  }, founder.token);
  const revTok = h.loginDirect('rev.id@gmail.com', 'sub-rev-id').session;
  const authTok = h.loginDirect('auth.id@gmail.com', 'sub-auth-id').session;
  h.loginDirect('app.id@gmail.com', 'sub-app-id');

  const wf = h.rpcOk('workflowActivate', {
    reportId: rep.id,
    reviewerId: revInv.principalId,
    operationId: uuid(9305),
  }, founder.token);
  const asg = h.rpcOk('siac43AssignMatrix', {
    reportId: rep.id,
    editionId: wf.editionId,
    expectedRevision: wf.revision,
    operationId: uuid(9306),
    assignments: [{ sectionId: 'p868', assignees: [authInv.principalId], dueDate: '2027-04-01', areaId: 'DIR', aspectIds: ['ASP-01'] }],
  }, founder.token);
  const saved = h.rpcOk('saveContent', {
    reportId: rep.id,
    editionId: wf.editionId,
    expectedRevision: asg.revision,
    operationId: uuid(9307),
    sectionId: 'p868',
    revision: 1,
    content: 'Contenido para trazabilidad.',
  }, authTok);
  const sub1 = h.rpcOk('siac43SectionDecision', {
    reportId: rep.id,
    editionId: wf.editionId,
    expectedRevision: saved.revision,
    operationId: uuid(9308),
    sectionId: 'p868',
    status: 'en_revision',
    observation: 'Envío inicial para revisión.',
  }, authTok);
  const ret1 = h.rpcOk('siac43SectionDecision', {
    reportId: rep.id,
    editionId: wf.editionId,
    expectedRevision: sub1.revision,
    operationId: uuid(9309),
    sectionId: 'p868',
    status: 'requiere_ajustes',
    observation: 'Agregar evidencia de indicadores.',
  }, revTok);
  h.rpcOk('siac43SectionDecision', {
    reportId: rep.id,
    editionId: wf.editionId,
    expectedRevision: ret1.revision,
    operationId: uuid(9310),
    sectionId: 'p868',
    status: 'en_revision',
    observation: 'Reenvío con indicadores.',
  }, authTok);

  // Verificar retrocompatibilidad sin includeBundle
  const wsPlain = h.rpcOk('siac43MyWorkspace', {}, founder.token);
  assert.equal(Object.prototype.hasOwnProperty.call(wsPlain, 'bundle'), false);

  // Verificar includeBundle: true para admin
  const wsBundled = h.rpcOk('siac43MyWorkspace', { includeBundle: true }, founder.token);
  assert.ok(wsBundled.bundle);
  assert.deepEqual(wsBundled.bundle.list, h.rpcOk('list', {}, founder.token));
  assert.deepEqual(wsBundled.bundle.users, h.rpcOk('siac43UsersList', {}, founder.token));
  assert.deepEqual(wsBundled.bundle.planningReports, h.rpcOk('siac42PlanningReports', {}, founder.token));
  assert.deepEqual(wsBundled.bundle.model, h.rpcOk('siac43ModelGet', {}, founder.token));
  assert.deepEqual(wsBundled.bundle.programGovernance, wsBundled.programGovernance);

  // Verificar includeBundle: true para no-admin (solo bundle.list, sin datos admin)
  const wsAuthBundled = h.rpcOk('siac43MyWorkspace', { includeBundle: true }, authTok);
  assert.ok(wsAuthBundled.bundle);
  assert.deepEqual(wsAuthBundled.bundle.list, h.rpcOk('list', {}, authTok));
  assert.equal(Object.prototype.hasOwnProperty.call(wsAuthBundled.bundle, 'users'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(wsAuthBundled.bundle, 'model'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(wsAuthBundled.bundle, 'programGovernance'), false);

  // Verificar identidades legibles y 0 ocurrencias de @actors.siac.invalid en TODAS las respuestas
  const userAudit = h.rpcOk('siac43UserAudit', {}, founder.token);
  const responses = [wsBundled, wsAuthBundled, userAudit, wsBundled.bundle.model];
  for (const resp of responses) {
    assert.equal(JSON.stringify(resp).includes('@actors.siac.invalid'), false,
      'Ninguna respuesta JSON puede exponer @actors.siac.invalid');
  }

  // Verificar actorName / actorEmail explícitos
  assert.ok(wsBundled.bundle.model.history[0].actorName);
  assert.ok(wsBundled.bundle.model.history[0].actorEmail);
  const progSummary = wsBundled.summary.programs.find(p => p.reportId === rep.id);
  const secDetail = progSummary.sectionDetails.find(s => s.sectionId === 'p868');
  assert.ok(secDetail.assignmentHistory[0].actorName);
  assert.ok(secDetail.assignmentHistory[0].actorEmail);
  assert.ok(secDetail.comments[0].actorName);
  assert.ok(secDetail.comments[0].actorEmail);
  assert.ok(progSummary.history[0].actorName);
  assert.ok(progSummary.history[0].actorEmail);
  assert.ok(wsBundled.reviewQueue[0].submittedByName);
  assert.ok(wsBundled.reviewQueue[0].submittedByEmail);
  assert.ok(wsBundled.programGovernance.requests[0].requestedByName);
  assert.ok(wsBundled.programGovernance.requests[0].requestedByEmail);
  assert.ok(userAudit.items[0].actorName);
});

test('5) Compatibilidad ES2020 estricta y sufijos globales _ en Siac43Domain.gs y Siac43Model.gs', () => {
  const { buildPackage } = require(STAGE43_SCRIPT);
  const files = buildPackage();
  assertGasCompatibility(files);
  for (const filePath of [DOMAIN43_FILE, MODEL43_FILE]) {
    const code = readFileSync(filePath, 'utf8');
    const topLevelDecls = [...code.matchAll(/^(?:function|const|let|var)\s+([A-Za-z_$][\w$]*)/gm)].map(m => m[1]);
    assert.ok(topLevelDecls.length > 0);
    for (const name of topLevelDecls) {
      assert.ok(name.endsWith('_'), `Identificador global sin sufijo _ en ${path.basename(filePath)}: ${name}`);
    }
  }
});
