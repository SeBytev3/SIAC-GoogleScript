'use strict';

const assert = require('node:assert/strict');
const { createHash, createHmac, generateKeyPairSync, sign } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { zipStore } = require('../scripts/export-local-zip.cjs');
const { docx, p: wordPara } = require('./fixtures/siac42-word.cjs');

const ROOT = path.resolve(__dirname, '..');
const STAGE43_SCRIPT = path.join(ROOT, 'scripts', 'stage-siac43-gmail.cjs');
const DOCS_DIR = path.join(ROOT, 'profiles', 'gmail42', 'src');

const plain = value => JSON.parse(JSON.stringify(value));
const digest = input => createHash('sha256').update(input).digest('base64url');
const sha256Hex = bytes => createHash('sha256').update(Buffer.from(bytes)).digest('hex');
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'siac43-gov-kid', alg: 'RS256', use: 'sig' };
const jwks = { keys: [jwk] };
const jwtHeader = { alg: 'RS256', kid: jwk.kid, typ: 'JWT' };
const encodeB64Url = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
const makeIdToken = (claims, key = pair.privateKey) => {
  const input = `${encodeB64Url(jwtHeader)}.${encodeB64Url(claims)}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')}`;
};

function makeMinimalZip(entries) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = buf => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, text } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8');
    const crc = crc32(dataBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    locals.push(local, dataBuf);
    centrals.push(central);
    offset += local.length + dataBuf.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

function makeMinimalDocxBase64(paragraphText = 'Contenido importado desde Word.') {
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>${paragraphText}</w:t></w:r></w:p>
  </w:body>
</w:document>`;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;
  return makeMinimalZip([
    { name: '[Content_Types].xml', text: contentTypes },
    { name: 'word/document.xml', text: xml },
  ]).toString('base64');
}

function createGovernanceHarness(options = {}) {
  const { buildPackage } = require(STAGE43_SCRIPT);
  const pkg = buildPackage(options.buildOptions);

  const owner = options.ownerEmail ?? 'siac44fundadordemo@gmail.com';
  const clientId = 'siac43-gov-synthetic.apps.googleusercontent.com';
  const clientSecret = 'synthetic-client-secret';
  const redirectUri = 'https://script.google.com/macros/s/siac43govsynthetic/exec';

  const initialProps = {
    SIAC_GMAIL_ENABLED: 'false',
    SIAC_GMAIL_SETUP_ENABLED: 'true',
    SIAC_GMAIL_OWNER_EMAIL: owner,
    SIAC_GMAIL_SPREADSHEET_ID: 'privateWorkbookSiac43GovSynthetic',
    SIAC_GMAIL_JOURNAL_ID: 'protectedJournalSiac43GovSynthetic',
    SIAC_GMAIL_EVIDENCE_FOLDER_ID: 'privateEvidenceSiac43GovSynthetic',
    SIAC_GMAIL_DOCS_FOLDER_ID: 'privateDocsSiac43GovSynthetic',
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
  if (options.founderEmail !== null) {
    initialProps.SIAC_GMAIL_FOUNDER_EMAIL = options.founderEmail ?? 'siac44fundadordemo@gmail.com';
  }
  const props = new Map(Object.entries(initialProps));

  const cacheMap = new Map();
  const driveFiles = new Map();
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
          if (driveFiles.has(id)) return plain(driveFiles.get(id));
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
        create(meta, mediaBlob) {
          assert.equal(state.locked, false, 'Drive create must not hold ScriptLock');
          const id = `drive_${++state.serial}`;
          const bytes = mediaBlob?.getBytes ? mediaBlob.getBytes() : [];
          driveFiles.set(id, {
            id,
            name: meta.name,
            parents: meta.parents,
            mimeType: meta.mimeType,
            bytes,
            ownedByMe: true,
            shared: false,
            trashed: false,
            owners: [{ emailAddress: owner, permissionId: 'owner-perm' }],
            appProperties: meta.appProperties || {},
          });
          return { id };
        },
        list() {
          return { files: [] };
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
      computeDigest: (_, value) => Array.from(createHash('sha256').update(Buffer.from(value)).digest(), b => b < 128 ? b : b - 256),
      computeHmacSha256Signature: (bytes, key) =>
        Array.from(createHmac('sha256', Buffer.from(key)).update(Buffer.from(bytes)).digest(), b => b < 128 ? b : b - 256),
      base64EncodeWebSafe: bytes => Buffer.from(Array.from(bytes, b => b & 255)).toString('base64url'),
      base64Encode: bytes => Buffer.from(Array.from(bytes, b => b & 255)).toString('base64'),
      base64Decode: text => Array.from(Buffer.from(text, 'base64'), b => b < 128 ? b : b - 256),
      newBlob: (value, mimeType, name) => {
        const buf = Buffer.isBuffer(value) ? value : Array.isArray(value)
          ? Buffer.from(value.map(b => b & 255))
          : Buffer.from(String(value));
        return {
          getBytes: () => Array.from(buf, b => b < 128 ? b : b - 256),
          getDataAsString: () => buf.toString('utf8'),
          getContentType: () => mimeType || 'application/octet-stream',
          getName: () => name || 'blob',
        };
      },
      zip: blobs => {
        const buf = zipStore(blobs.map(b => [b.getName(), Buffer.from(b.getBytes().map(x => x & 255))]));
        return {
          getBytes: () => Array.from(buf, b => b < 128 ? b : b - 256),
          getContentType: () => 'application/zip',
        };
      },
      unzip: blob => {
        assert.equal(state.locked, false, 'unzip must not hold ScriptLock');
        const bytes = Buffer.from(blob.getBytes().map(b => b & 255));
        const entries = [];
        for (let p = 0; p + 30 <= bytes.length && bytes.readUInt32LE(p) === 0x04034b50;) {
          const compMethod = bytes.readUInt16LE(p + 8);
          const compSize = bytes.readUInt32LE(p + 18);
          const nameLen = bytes.readUInt16LE(p + 26);
          const extraLen = bytes.readUInt16LE(p + 28);
          const nameStart = p + 30;
          const dataStart = nameStart + nameLen + extraLen;
          const dataEnd = dataStart + compSize;
          assert.equal(compMethod, 0, 'test unzip expects STORED entries');
          const entryName = bytes.toString('utf8', nameStart, nameStart + nameLen);
          const entryBuf = bytes.subarray(dataStart, dataEnd);
          entries.push({
            getName: () => entryName,
            getBytes: () => Array.from(entryBuf, b => b < 128 ? b : b - 256),
            getDataAsString: () => entryBuf.toString('utf8'),
          });
          p = dataEnd;
        }
        return entries;
      },
      getUuid: () => uuid(++state.serial),
    },
    XmlService: {
      getNamespace: uri => ({ getURI: () => uri }),
      parse(xml) {
        const stack = [];
        const namespace = uri => ({ getURI: () => uri });
        let rootNode;
        for (const part of xml.match(/<[^>]+>|[^<]+/g) || []) {
          if (part.startsWith('<?')) continue;
          if (part.startsWith('</')) { stack.pop(); continue; }
          const parent = stack[stack.length - 1];
          if (!part.startsWith('<')) { if (parent) parent.text += part; continue; }
          const qname = /^<([\w:.-]+)/.exec(part)[1];
          const split = name => name.split(':').length === 1 ? ['', name] : name.split(':');
          const attrs = [...part.matchAll(/([\w:.-]+)="([^"]*)"/g)];
          const scopes = new Map(parent ? parent.scopes : undefined);
          for (const [, key, value] of attrs) {
            if (key === 'xmlns') scopes.set('', value);
            else if (key.startsWith('xmlns:')) scopes.set(key.slice(6), value);
          }
          const [prefix, name] = split(qname);
          const node = {
            scopes, children: [], text: '',
            getName: () => name,
            getNamespace: () => namespace(scopes.get(prefix)),
            getChildren: () => node.children,
            getText: () => node.text,
            getAttribute(key, ns) {
              const hit = attrs.find(([, attrName]) => {
                const [p, label] = split(attrName);
                return label === key && (ns ? p && scopes.get(p) === ns.getURI() : !p);
              });
              return hit ? { getValue: () => hit[2] } : null;
            },
          };
          if (parent) parent.children.push(node); else rootNode = node;
          if (!part.endsWith('/>')) stack.push(node);
        }
        return { getRootElement: () => rootNode };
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

  function bootstrapLegacyAdmin(adminEmail = 'siac44.planeacion.demo@gmail.com', adminSub = 'sub-planeacion-demo-1') {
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
    return { adminId: invite.principalId, token: session.session, email: adminEmail, sub: adminSub };
  }

  function bootstrapFounder(founderEmail = 'siac44fundadordemo@gmail.com', fullName = 'Fundador Demo SIAC', sub = 'sub-founder-1') {
    assert.equal(ctx.siacGmailInitializeFromEditor_().status, 'initialized');
    const res = plain(ctx.siac43FounderBootstrapFromEditor_({
      requestId: 'founder-boot-1',
      email: founderEmail,
      fullName,
    }));
    props.set('SIAC_GMAIL_ENABLED', 'true');
    const session = loginDirect(founderEmail, sub);
    return { founderId: res.principalId, token: session.session, email: founderEmail, sub, receipt: res };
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

  return {
    pkg,
    ctx,
    props,
    cacheMap,
    state,
    owner,
    bootstrapLegacyAdmin,
    bootstrapFounder,
    loginDirect,
    rpc,
    rpcOk,
    advanceClock(ms) { state.now += ms; },
  };
}

test('1) founderBootstrap: requiere FOUNDER_EMAIL, rechaza USER_DEPLOYING sin bootstrap/OIDC, es idempotente y vincula owner_admin', () => {
  // 1a) Sin SIAC_GMAIL_FOUNDER_EMAIL configurado, founderBootstrap falla y loginDirect como ownerEmail falla
  const hNoFounder = createGovernanceHarness({ founderEmail: null, ownerEmail: 'siac44fundadordemo@gmail.com' });
  assert.equal(hNoFounder.ctx.siacGmailInitializeFromEditor_().status, 'initialized');
  assert.throws(() => hNoFounder.ctx.siac43FounderBootstrapFromEditor_({
    requestId: 'fb-no-prop',
    email: 'siac44fundadordemo@gmail.com',
    fullName: 'Fundador Demo SIAC',
  }));
  hNoFounder.props.set('SIAC_GMAIL_ENABLED', 'true');
  assert.throws(() => hNoFounder.loginDirect('siac44fundadordemo@gmail.com', 'sub-owner'), /callback did not emit handoff/);

  // 1b) Con FOUNDER_EMAIL pero SIN haber ejecutado founderBootstrap, USER_DEPLOYING nunca otorga acceso admin
  const hUnbootstrapped = createGovernanceHarness({ ownerEmail: 'siac44fundadordemo@gmail.com', founderEmail: 'siac44fundadordemo@gmail.com' });
  assert.equal(hUnbootstrapped.ctx.siacGmailInitializeFromEditor_().status, 'initialized');
  hUnbootstrapped.props.set('SIAC_GMAIL_ENABLED', 'true');
  assert.throws(() => hUnbootstrapped.loginDirect('siac44fundadordemo@gmail.com', 'sub-owner'), /callback did not emit handoff/);

  // 1c) founderBootstrap con email distinto a FOUNDER_EMAIL falla; con actor != ownerEmail falla
  const h = createGovernanceHarness({ ownerEmail: 'siac44fundadordemo@gmail.com', founderEmail: 'siac44fundadordemo@gmail.com' });
  assert.equal(h.ctx.siacGmailInitializeFromEditor_().status, 'initialized');
  assert.throws(() => h.ctx.siac43FounderBootstrapFromEditor_({
    requestId: 'fb-wrong-email',
    email: 'otro@gmail.com',
    fullName: 'Otro',
  }));
  h.state.active = 'intruso@gmail.com';
  assert.throws(() => h.ctx.siac43FounderBootstrapFromEditor_({
    requestId: 'fb-wrong-actor',
    email: 'siac44fundadordemo@gmail.com',
    fullName: 'Fundador Demo',
  }));
  h.state.active = h.owner;

  // 1d) Ejecución desde propiedad SIAC_GMAIL_FOUNDER_JSON + replay idempotente
  h.props.set('SIAC_GMAIL_FOUNDER_JSON', JSON.stringify({
    requestId: 'fb-1',
    email: 'siac44fundadordemo@gmail.com',
    fullName: 'Fundador Demo SIAC',
  }));
  const r1 = plain(h.ctx.siac43FounderBootstrapFromEditor_());
  assert.equal(r1.replayed, false);
  assert.equal(r1.action, 'founderBootstrap');
  assert.ok(r1.principalId);

  const rReplay = plain(h.ctx.siac43FounderBootstrapFromEditor_());
  assert.equal(rReplay.replayed, true);
  assert.equal(rReplay.principalId, r1.principalId);

  // 1e) Habilitar y autenticar vía OIDC completo -> autoBind a owner_admin
  h.props.set('SIAC_GMAIL_ENABLED', 'true');
  const sess = h.loginDirect('siac44fundadordemo@gmail.com', 'sub-founder-1');
  assert.ok(sess.session);

  const ws = h.rpcOk('siac43MyWorkspace', {}, sess.session);
  assert.equal(ws.profile.isAdmin, true);
  assert.equal(ws.profile.isOwnerAdmin, true);
  assert.ok(ws.profile.roles.includes('superadministrador'));

  const users = h.rpcOk('siac43UsersList', {}, sess.session);
  assert.equal(users.isOwnerAdmin, true);
  assert.equal(users.ownerAdminId, r1.principalId);
  const founderRow = users.principals.find(p => p.id === r1.principalId);
  assert.equal(founderRow.status, 'bound');
  assert.equal(founderRow.isOwnerAdmin, true);
  assert.equal(founderRow.isAdmin, true);
  assert.deepEqual(founderRow.grants, [{ role: 'superadministrador' }]);
});

test('2) migrateFounder sobre libro SIAC 4.2 existente con siac44.planeacion.demo@gmail.com: preserva Planeación Demo intacta e inserta/promueve fundador sin duplicar', () => {
  // Caso A: Planeación Demo ya bootstrapped en 4.2, siac44fundadordemo@gmail.com no existe todavía
  const h = createGovernanceHarness({ ownerEmail: 'siac44fundadordemo@gmail.com', founderEmail: 'siac44fundadordemo@gmail.com' });
  const planeacionDemo = h.bootstrapLegacyAdmin('siac44.planeacion.demo@gmail.com', 'sub-planeacion-demo-42');

  // founderBootstrap debe fallar si ya está bootstrapped
  assert.throws(() => h.ctx.siac43FounderBootstrapFromEditor_({
    requestId: 'fb-already-boot',
    email: 'siac44fundadordemo@gmail.com',
    fullName: 'Fundador Demo SIAC',
  }));

  const rt = h.ctx.siacGmailRuntime_();
  let beforePlaneacionDemo;
  rt.transaction(store => {
    const view = rt.registry.state(store);
    beforePlaneacionDemo = plain(view.principals.get(planeacionDemo.adminId));
  });

  const mig1 = plain(h.ctx.siac43MigrateFounderFromEditor_({
    requestId: 'mig-founder-1',
    email: 'siac44fundadordemo@gmail.com',
    fullName: 'Fundador Demo SIAC',
  }));
  assert.equal(mig1.replayed, false);
  assert.equal(mig1.action, 'migrateFounder');
  assert.notEqual(mig1.principalId, planeacionDemo.adminId);

  // Replay con mismo requestId y con distinto requestId -> idempotente sin duplicar
  const migReplay1 = plain(h.ctx.siac43MigrateFounderFromEditor_({
    requestId: 'mig-founder-1',
    email: 'siac44fundadordemo@gmail.com',
    fullName: 'Fundador Demo SIAC',
  }));
  assert.equal(migReplay1.replayed, true);
  assert.equal(migReplay1.principalId, mig1.principalId);

  const migReplay2 = plain(h.ctx.siac43MigrateFounderFromEditor_({
    requestId: 'mig-founder-2',
    email: 'siac44fundadordemo@gmail.com',
    fullName: 'Fundador Demo SIAC',
  }));
  assert.equal(migReplay2.replayed, true);
  assert.equal(migReplay2.principalId, mig1.principalId);

  // Verificar que Planeación Demo no cambió en lo absoluto (id, sub, epoch, grants)
  rt.transaction(store => {
    const view = rt.registry.state(store);
    const afterPlaneacionDemo = plain(view.principals.get(planeacionDemo.adminId));
    assert.deepEqual(afterPlaneacionDemo, beforePlaneacionDemo);
  });

  // Fundador ingresa por OIDC -> bound como owner_admin; Planeación Demo sigue operando como admin (no owner_admin)
  const founderSess = h.loginDirect('siac44fundadordemo@gmail.com', 'sub-fundador-demo-1');
  const wsFounder = h.rpcOk('siac43MyWorkspace', {}, founderSess.session);
  assert.equal(wsFounder.profile.isOwnerAdmin, true);
  assert.equal(wsFounder.profile.isAdmin, true);

  const wsPlaneacionDemo = h.rpcOk('siac43MyWorkspace', {}, planeacionDemo.token);
  assert.equal(wsPlaneacionDemo.profile.isOwnerAdmin, false);
  assert.equal(wsPlaneacionDemo.profile.isAdmin, true);

  // Caso B: libro existente donde founderEmail != ownerEmail y founder ya estaba bound como admin/reader
  const hProm = createGovernanceHarness({ ownerEmail: 'custodio.tecnico@gmail.com', founderEmail: 'siac44fundadordemo@gmail.com' });
  const planeacionDemoB = hProm.bootstrapLegacyAdmin('siac44.planeacion.demo@gmail.com', 'sub-planeacion-demo-b');
  const existingFounderInv = hProm.rpcOk('siac43UserInvite', {
    requestId: 'inv-fundador-demo-prev',
    email: 'siac44fundadordemo@gmail.com',
    fullName: 'Fundador Demo',
    areaId: 'TIC',
    grants: [{ role: 'admin' }],
  }, planeacionDemoB.token);
  hProm.loginDirect('siac44fundadordemo@gmail.com', 'sub-fundador-demo-prev');
  const migProm = plain(hProm.ctx.siac43MigrateFounderFromEditor_({
    requestId: 'mig-prom-1',
    email: 'siac44fundadordemo@gmail.com',
    fullName: 'Fundador Demo',
  }));
  assert.equal(migProm.replayed, false);
  assert.equal(migProm.principalId, existingFounderInv.principalId);
  const founderPromSess = hProm.loginDirect('siac44fundadordemo@gmail.com', 'sub-fundador-demo-prev');
  const wsProm = hProm.rpcOk('siac43MyWorkspace', {}, founderPromSess.session);
  assert.equal(wsProm.profile.isOwnerAdmin, true);
  assert.equal(hProm.rpcOk('siac43UsersList', {}, founderPromSess.session).principals.filter(p => p.email === 'siac44fundadordemo@gmail.com').length, 1);
});

test('3) Jerarquía 4 roles: admin no puede otorgar/retirar admin u owner_admin ni suspender/revocar owner_admin u otro admin', () => {
  const h = createGovernanceHarness();
  const founder = h.bootstrapFounder();
  h.rpcOk('syncPrograms', {}, founder.token);
  const progId = 'prog-fe7aa937d845b3bd0dead710';

  // owner_admin crea un admin (Planeación Demo), otro admin (Carlos) y un usuario estándar (Ana)
  const planeacionDemoInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-planeacionDemo',
    email: 'siac44.planeacion.demo@gmail.com',
    fullName: 'Planeación Demo',
    areaId: 'PLA',
    grants: [{ role: 'admin' }],
  }, founder.token);
  const planeacionDemoSess = h.loginDirect('siac44.planeacion.demo@gmail.com', 'sub-planeacion-demo');

  const carlosInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-carlos',
    email: 'carlos.admin@gmail.com',
    fullName: 'Carlos Admin',
    areaId: 'DIR',
    grants: [{ role: 'admin' }],
  }, founder.token);
  h.loginDirect('carlos.admin@gmail.com', 'sub-carlos');

  const anaInv = h.rpcOk('siac43UserInvite', {
    requestId: 'inv-ana',
    email: 'ana.coord@gmail.com',
    fullName: 'Ana Coord',
    areaId: 'D ING',
    grants: [{ role: 'coordination', programId: progId }],
  }, planeacionDemoSess.session);
  h.loginDirect('ana.coord@gmail.com', 'sub-ana');

  // Nadie vía web puede otorgar owner_admin
  const webOwnerInvite = h.rpc('siac43UserInvite', {
    requestId: 'inv-web-owner',
    email: 'falso.owner@gmail.com',
    fullName: 'Falso Owner',
    areaId: 'TIC',
    grants: [{ role: 'owner_admin' }],
  }, founder.token);
  assert.equal(webOwnerInvite.ok, false);

  const webOwnerUpdate = h.rpc('siac43UserUpdate', {
    requestId: 'upd-web-owner',
    principalId: anaInv.principalId,
    fullName: 'Ana Coord',
    areaId: 'D ING',
    grants: [{ role: 'owner_admin' }],
  }, founder.token);
  assert.equal(webOwnerUpdate.ok, false);

  const webOwnerSetGrants = h.rpc('registryMutate', {
    requestId: 'sg-web-owner',
    action: 'setGrants',
    principalId: anaInv.principalId,
    grants: [{ role: 'owner_admin' }],
  }, founder.token);
  assert.equal(webOwnerSetGrants.ok, false);

  // admin (Planeación Demo) NO puede invitar con rol admin ni otorgar admin a Ana
  const adminInvAdmin = h.rpc('siac43UserInvite', {
    requestId: 'inv-admin-by-admin',
    email: 'nuevo.admin@gmail.com',
    fullName: 'Nuevo Admin',
    areaId: 'PLA',
    grants: [{ role: 'admin' }],
  }, planeacionDemoSess.session);
  assert.equal(adminInvAdmin.ok, false);
  assert.equal(adminInvAdmin.error.code, 'FORBIDDEN');

  const adminGrantAdmin = h.rpc('siac43UserUpdate', {
    requestId: 'upd-admin-by-admin',
    principalId: anaInv.principalId,
    fullName: 'Ana Coord',
    areaId: 'D ING',
    grants: [{ role: 'admin' }],
  }, planeacionDemoSess.session);
  assert.equal(adminGrantAdmin.ok, false);
  assert.equal(adminGrantAdmin.error.code, 'FORBIDDEN');

  // admin NO puede retirar rol admin ni suspender/revocar a Carlos ni a founder
  assert.equal(h.rpc('siac43UserUpdate', {
    requestId: 'strip-carlos',
    principalId: carlosInv.principalId,
    fullName: 'Carlos Admin',
    areaId: 'DIR',
    grants: [{ role: 'reader', programId: progId }],
  }, planeacionDemoSess.session).ok, false);

  assert.equal(h.rpc('siac43UserToggle', {
    requestId: 'susp-carlos',
    principalId: carlosInv.principalId,
    action: 'suspend',
  }, planeacionDemoSess.session).ok, false);

  assert.equal(h.rpc('siac43UserToggle', {
    requestId: 'susp-founder-by-admin',
    principalId: founder.founderId,
    action: 'suspend',
  }, planeacionDemoSess.session).ok, false);

  assert.equal(h.rpc('siac43UserUpdate', {
    requestId: 'upd-founder-by-admin',
    principalId: founder.founderId,
    fullName: 'Hack Founder',
    areaId: 'PLA',
    grants: [{ role: 'owner_admin' }],
  }, planeacionDemoSess.session).ok, false);

  // Ni siquiera owner_admin puede suspenderse o revocarse directamente vía web
  assert.equal(h.rpc('siac43UserToggle', {
    requestId: 'susp-self-owner',
    principalId: founder.founderId,
    action: 'suspend',
  }, founder.token).ok, false);
  assert.equal(h.rpc('siac43UserToggle', {
    requestId: 'rev-self-owner',
    principalId: founder.founderId,
    action: 'revoke',
  }, founder.token).ok, false);

  // owner_admin SÍ puede degradar o suspender a Carlos (admin)
  h.rpcOk('siac43UserToggle', {
    requestId: 'susp-carlos-by-owner',
    principalId: carlosInv.principalId,
    action: 'suspend',
  }, founder.token);
  h.rpcOk('siac43UserToggle', {
    requestId: 'rest-carlos-by-owner',
    principalId: carlosInv.principalId,
    action: 'restore',
  }, founder.token);
  h.rpcOk('siac43UserUpdate', {
    requestId: 'demote-carlos-by-owner',
    principalId: carlosInv.principalId,
    fullName: 'Carlos Lector',
    areaId: 'DIR',
    grants: [{ role: 'reader', programId: progId }],
  }, founder.token);

  // admin (Planeación Demo) SÍ puede gestionar usuarios no-admin (ej. Ana)
  h.rpcOk('siac43UserUpdate', {
    requestId: 'upd-ana-by-planeacionDemo',
    principalId: anaInv.principalId,
    fullName: 'Ana María Coordinadora',
    areaId: 'D ING',
    grants: [{ role: 'coordination', programId: progId }, { role: 'approver', programId: progId }],
  }, planeacionDemoSess.session);
  assert.ok(planeacionDemoInv.principalId);
});

test('4) Transferencia segura en 2 pasos (Propose -> Cancel / Accept con keep_admin y demote_none) + auditoría', () => {
  const h = createGovernanceHarness();
  const founder = h.bootstrapFounder();
  h.rpcOk('syncPrograms', {}, founder.token);
  const progId = 'prog-fe7aa937d845b3bd0dead710';

  const planeacionDemoInv = h.rpcOk('siac43UserInvite', {
    requestId: 't-inv-planeacionDemo',
    email: 'siac44.planeacion.demo@gmail.com',
    fullName: 'Planeación Demo',
    areaId: 'PLA',
    grants: [{ role: 'admin' }, { role: 'coordination', programId: progId }],
  }, founder.token);

  // No puede proponer a usuario pending sin sub verificado
  const propPending = h.rpc('siac43OwnerTransferPropose', {
    requestId: 'prop-pending',
    toPrincipalId: planeacionDemoInv.principalId,
    priorAdminMode: 'keep_admin',
  }, founder.token);
  assert.equal(propPending.ok, false);

  const planeacionDemoSess = h.loginDirect('siac44.planeacion.demo@gmail.com', 'sub-planeacion-demo-t');

  // admin no-owner_admin no puede proponer transferencia
  assert.equal(h.rpc('siac43OwnerTransferPropose', {
    requestId: 'prop-by-admin',
    toPrincipalId: founder.founderId,
    priorAdminMode: 'keep_admin',
  }, planeacionDemoSess.session).error.code, 'FORBIDDEN');

  // Proposición válida
  const prop1 = h.rpcOk('siac43OwnerTransferPropose', {
    requestId: 'prop-1',
    toPrincipalId: planeacionDemoInv.principalId,
    priorAdminMode: 'keep_admin',
  }, founder.token);
  assert.ok(prop1.ownershipTransfer);
  assert.equal(prop1.ownershipTransfer.toPrincipalId, planeacionDemoInv.principalId);

  // No permite segunda transferencia concurrente
  assert.equal(h.rpc('siac43OwnerTransferPropose', {
    requestId: 'prop-dup',
    toPrincipalId: planeacionDemoInv.principalId,
    priorAdminMode: 'demote_none',
  }, founder.token).error.code, 'CONFLICT');

  // Cancelación por owner_admin
  h.rpcOk('siac43OwnerTransferCancel', {
    requestId: 'cancel-1',
    reason: 'Cambio de modalidad',
  }, founder.token);

  // Nueva proposición con demote_none -> expira tras 72h -> aceptada falla -> nueva proposición -> aceptada
  h.rpcOk('siac43OwnerTransferPropose', {
    requestId: 'prop-2',
    toPrincipalId: planeacionDemoInv.principalId,
    priorAdminMode: 'demote_none',
  }, founder.token);

  // Otra persona no puede aceptar
  assert.equal(h.rpc('siac43OwnerTransferAccept', {
    requestId: 'acc-wrong-actor',
    confirmTransfer: true,
  }, founder.token).error.code, 'FORBIDDEN');

  // Sin confirmTransfer === true falla
  assert.equal(h.rpc('siac43OwnerTransferAccept', {
    requestId: 'acc-unconfirmed',
    confirmTransfer: false,
  }, planeacionDemoSess.session).ok, false);

  // Expirada (>= 72h) falla incluso con sesiones OIDC frescas
  h.advanceClock(72 * 3600000 + 1000);
  const planeacionDemoAfter72h = h.loginDirect('siac44.planeacion.demo@gmail.com', 'sub-planeacion-demo-t');
  const founderAfter72h = h.loginDirect('siac44fundadordemo@gmail.com', 'sub-founder-1');
  const expiredAcc = h.rpc('siac43OwnerTransferAccept', {
    requestId: 'acc-expired',
    confirmTransfer: true,
  }, planeacionDemoAfter72h.session);
  assert.equal(expiredAcc.ok, false);
  assert.equal(expiredAcc.error.code, 'INVALID_STATE');

  // Reintento limpio: cancelar expirada y proponer keep_admin
  h.rpcOk('siac43OwnerTransferCancel', {
    requestId: 'cancel-exp',
    reason: 'Expirada',
  }, founderAfter72h.session);
  h.rpcOk('siac43OwnerTransferPropose', {
    requestId: 'prop-3',
    toPrincipalId: planeacionDemoInv.principalId,
    priorAdminMode: 'keep_admin',
  }, founderAfter72h.session);

  // Destinatario ve la propuesta en su workspace y acepta con su sesión OIDC
  const wsPlaneacionDemoBefore = h.rpcOk('siac43MyWorkspace', {}, planeacionDemoAfter72h.session);
  assert.equal(wsPlaneacionDemoBefore.ownershipTransfer.toPrincipalId, planeacionDemoInv.principalId);

  const acc = h.rpcOk('siac43OwnerTransferAccept', {
    requestId: 'acc-3',
    confirmTransfer: true,
  }, planeacionDemoAfter72h.session);
  assert.equal(acc.ownerAdminId, planeacionDemoInv.principalId);
  assert.match(acc.nextSession, /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
  assert.ok(Number.isSafeInteger(acc.nextExpiresAt) && acc.nextExpiresAt > h.state.now);

  // Sesiones previas pierden validez por incremento de epoch; token rotado acc.nextSession funciona de inmediato
  const oldFounderRes = h.rpc('siac43MyWorkspace', {}, founderAfter72h.session);
  assert.equal(oldFounderRes.ok, false);
  assert.equal(oldFounderRes.error.code, 'UNAUTHENTICATED');
  const oldPlaneacionDemoRes = h.rpc('siac43MyWorkspace', {}, planeacionDemoAfter72h.session);
  assert.equal(oldPlaneacionDemoRes.ok, false);
  assert.equal(oldPlaneacionDemoRes.error.code, 'UNAUTHENTICATED');

  const wsPlaneacionDemoRotated = h.rpcOk('siac43MyWorkspace', {}, acc.nextSession);
  assert.equal(wsPlaneacionDemoRotated.profile.isOwnerAdmin, true);
  assert.equal(wsPlaneacionDemoRotated.profile.isAdmin, true);

  const planeacionDemoNew = h.loginDirect('siac44.planeacion.demo@gmail.com', 'sub-planeacion-demo-t');
  const founderNew = h.loginDirect('siac44fundadordemo@gmail.com', 'sub-founder-1');

  const wsPlaneacionDemoNew = h.rpcOk('siac43MyWorkspace', {}, planeacionDemoNew.session);
  assert.equal(wsPlaneacionDemoNew.profile.isOwnerAdmin, true);
  assert.equal(wsPlaneacionDemoNew.profile.isAdmin, true);

  const wsFounderNew = h.rpcOk('siac43MyWorkspace', {}, founderNew.session);
  assert.equal(wsFounderNew.profile.isOwnerAdmin, false);
  assert.equal(wsFounderNew.profile.isAdmin, true);

  // Planeación Demo ahora puede proponer transferencia de vuelta con demote_none
  h.rpcOk('siac43OwnerTransferPropose', {
    requestId: 'prop-back',
    toPrincipalId: founder.founderId,
    priorAdminMode: 'demote_none',
  }, planeacionDemoNew.session);
  h.rpcOk('siac43OwnerTransferAccept', {
    requestId: 'acc-back',
    confirmTransfer: true,
  }, founderNew.session);

  const founderFinal = h.loginDirect('siac44fundadordemo@gmail.com', 'sub-founder-1');
  const planeacionDemoFinal = h.loginDirect('siac44.planeacion.demo@gmail.com', 'sub-planeacion-demo-t');
  assert.equal(h.rpcOk('siac43MyWorkspace', {}, founderFinal.session).profile.isOwnerAdmin, true);
  const wsPlaneacionDemoDemoted = h.rpcOk('siac43MyWorkspace', {}, planeacionDemoFinal.session);
  assert.equal(wsPlaneacionDemoDemoted.profile.isOwnerAdmin, false);
  assert.equal(wsPlaneacionDemoDemoted.profile.isAdmin, false);
  assert.ok(wsPlaneacionDemoDemoted.profile.roles.includes('gestor_planeacion'));
  assert.equal(wsPlaneacionDemoDemoted.profile.scopeCapabilities.coordinate, true, 'El acceso al programa se conserva');

  const audit = h.rpcOk('siac43UserAudit', {}, founderFinal.session);
  const actions = audit.items.map(it => it.action);
  assert.ok(actions.includes('ownerTransferPropose'));
  assert.ok(actions.includes('ownerTransferCancel'));
  assert.ok(actions.includes('ownerTransferAccept'));
});

test('5) Recuperación de propietario por editor (siac43RecoverOwnerFromEditor_): exige paused + setup + custodio + target bound activo', () => {
  const h = createGovernanceHarness();
  const founder = h.bootstrapFounder();

  const planeacionDemoInv = h.rpcOk('siac43UserInvite', {
    requestId: 'rec-inv-planeacionDemo',
    email: 'siac44.planeacion.demo@gmail.com',
    fullName: 'Planeación Demo',
    areaId: 'PLA',
    grants: [{ role: 'admin' }],
  }, founder.token);

  // Rechaza mientras SIAC_GMAIL_ENABLED === 'true'
  assert.throws(() => h.ctx.siac43RecoverOwnerFromEditor_({
    requestId: 'rec-enabled',
    targetPrincipalId: planeacionDemoInv.principalId,
    reason: 'Cuenta principal inaccesible',
  }));

  // Pausar plataforma, pero target sigue pending -> rechaza
  h.props.set('SIAC_GMAIL_ENABLED', 'false');
  assert.throws(() => h.ctx.siac43RecoverOwnerFromEditor_({
    requestId: 'rec-pending',
    targetPrincipalId: planeacionDemoInv.principalId,
    reason: 'Cuenta principal inaccesible',
  }));

  // Habilitar para que Planeación Demo haga login bound, luego pausar
  h.props.set('SIAC_GMAIL_ENABLED', 'true');
  h.loginDirect('siac44.planeacion.demo@gmail.com', 'sub-planeacion-demo-rec');
  h.props.set('SIAC_GMAIL_ENABLED', 'false');

  // Leer desde propiedad SIAC_GMAIL_RECOVER_OWNER_JSON
  h.props.set('SIAC_GMAIL_RECOVER_OWNER_JSON', JSON.stringify({
    requestId: 'rec-1',
    targetPrincipalId: planeacionDemoInv.principalId,
    reason: 'Pérdida verificada de acceso al correo del fundador',
  }));
  const rec = plain(h.ctx.siac43RecoverOwnerFromEditor_());
  assert.equal(rec.replayed, false);
  assert.equal(rec.action, 'editorRecoverOwner');
  assert.equal(rec.principalId, planeacionDemoInv.principalId);

  // Reactivar: Planeación Demo es owner_admin, fundador anterior quedó suspendido
  h.props.set('SIAC_GMAIL_ENABLED', 'true');
  const planeacionDemoNew = h.loginDirect('siac44.planeacion.demo@gmail.com', 'sub-planeacion-demo-rec');
  assert.equal(h.rpcOk('siac43MyWorkspace', {}, planeacionDemoNew.session).profile.isOwnerAdmin, true);
  assert.throws(() => h.loginDirect('siac44fundadordemo@gmail.com', 'sub-founder-1'), /callback did not emit handoff/);
});

test('6) Cierre de las 3 observaciones menores de Reviewer: canales bloqueados en revisión/aprobado, fullName en Excel y reviewer estricto', () => {
  const h = createGovernanceHarness();
  const founder = h.bootstrapFounder();
  h.rpcOk('syncPrograms', {}, founder.token);
  const progId = 'prog-fe7aa937d845b3bd0dead710';

  const coordInv = h.rpcOk('siac43UserInvite', {
    requestId: 'obs-inv-c', email: 'coord.obs@gmail.com', fullName: 'Coord Obs',
    areaId: 'DIR', grants: [{ role: 'coordination', programId: progId }],
  }, founder.token);
  const coordTok = h.loginDirect('coord.obs@gmail.com', 'sub-c-obs').session;

  const rep = h.rpcOk('createReport', {
    requestId: uuid(100),
    programId: progId,
    title: 'Informe Observaciones',
    period: '2026-2',
    macrostructureId: 'alta-2025',
    reportYear: 2026,
  }, coordTok);
  assert.ok(coordInv.principalId);

  const revAInv = h.rpcOk('siac43UserInvite', {
    requestId: 'obs-inv-ra', email: 'reva.obs@gmail.com', fullName: 'Revisor A',
    areaId: 'SAC', grants: [{ role: 'reviewer', programId: progId, reportId: rep.id }],
  }, founder.token);
  const revBInv = h.rpcOk('siac43UserInvite', {
    requestId: 'obs-inv-rb', email: 'revb.obs@gmail.com', fullName: 'Revisor B',
    areaId: 'SAC', grants: [{ role: 'reviewer', programId: progId, reportId: rep.id }],
  }, founder.token);
  const appInv = h.rpcOk('siac43UserInvite', {
    requestId: 'obs-inv-app', email: 'app.obs@gmail.com', fullName: 'Aprobador Obs',
    areaId: 'DIR', grants: [{ role: 'approver', programId: progId, reportId: rep.id }],
  }, founder.token);
  const authorInv = h.rpcOk('siac43UserInvite', {
    requestId: 'obs-inv-a', email: 'autor.obs@gmail.com', fullName: 'Autor Inicial',
    areaId: 'D ING', grants: [
      { role: 'author', programId: progId, reportId: rep.id, sectionId: 'p868' },
      { role: 'author', programId: progId, reportId: rep.id, sectionId: 'p959' },
    ],
  }, founder.token);
  assert.ok(appInv.principalId && revBInv.principalId);

  const revATok = h.loginDirect('reva.obs@gmail.com', 'sub-ra-obs').session;
  const revBTok = h.loginDirect('revb.obs@gmail.com', 'sub-rb-obs').session;
  h.loginDirect('app.obs@gmail.com', 'sub-app-obs');
  const authorTok = h.loginDirect('autor.obs@gmail.com', 'sub-a-obs').session;

  const wf = h.rpcOk('workflowActivate', {
    programId: progId, reportId: rep.id, reviewerId: revAInv.principalId, operationId: uuid(101),
  }, coordTok);

  // Observación (c): revB NO es workflow.reviewerEmail -> no ve el informe en workspace y no puede decidir revisión
  const wsRevB = h.rpcOk('siac43MyWorkspace', {}, revBTok);
  assert.equal(wsRevB.summary.programs.length, 0);

  // Asignar p868 (factor 1) y p959 (factor 2) al autor, y una subsección de p868 con tabla si existe o p868/p959
  const repView0 = h.rpcOk('getReport', { reportId: rep.id }, coordTok);
  const secWithTable = repView0.sections.find(s => s.id.startsWith('p868') || s.parentId === 'p868') &&
    repView0.sections.find(s => s.tableTemplates?.length && (s.id === 'p868' || s.parentId === 'p868'));
  const sec868 = repView0.sections.find(s => s.id === 'p868');
  const sec959 = repView0.sections.find(s => s.id === 'p959');

  const assignRes = h.rpcOk('siac43AssignMatrix', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: wf.revision, operationId: uuid(102),
    assignments: [
      { sectionId: 'p868', assignees: [authorInv.principalId], dueDate: '2027-04-01', areaId: 'D ING', aspectIds: ['ASP-01'] },
      { sectionId: 'p959', assignees: [authorInv.principalId], dueDate: '2027-04-01', areaId: 'D ING', aspectIds: ['ASP-06'] },
    ],
  }, coordTok);

  // Guardar contenido en p868 y p959 y evidencia inicial en p959 (para attach posterior)
  const sc1 = h.rpcOk('saveContent', {
    programId: progId, reportId: rep.id, editionId: wf.editionId, expectedRevision: assignRes.revision,
    operationId: uuid(103), sectionId: 'p868', revision: sec868.revision + 1, content: 'Contenido p868.',
  }, authorTok);
  const sc2 = h.rpcOk('saveContent', {
    programId: progId, reportId: rep.id, editionId: wf.editionId, expectedRevision: sc1.revision,
    operationId: uuid(104), sectionId: 'p959', revision: sec959.revision + 1, content: 'Contenido p959.',
  }, authorTok);
  const evBase = h.rpcOk('evidenceLink', {
    programId: progId, reportId: rep.id, editionId: wf.editionId, expectedRevision: sc2.revision,
    operationId: uuid(105), title: 'Evidencia base', url: 'https://ucc.edu.co/ev-base', sectionIds: ['p959'],
  }, authorTok);
  const evList = h.rpcOk('evidenceList', { reportId: rep.id }, authorTok);
  const evBaseItem = evList.items.find(it => it.title === 'Evidencia base');
  const evBaseVer = evBaseItem.versionId;

  // Buscar cualquier sección dentro de p868 que tenga tableTemplate para probar anchorId también
  const tableTarget = secWithTable || repView0.sections.find(s => s.tableTemplates?.length);
  const tableAnchorId = tableTarget ? (tableTarget.tableTemplates[0].anchorId || tableTarget.id) : null;

  // Enviar p868 a revisión ('en_revision')
  const send868 = h.rpcOk('siac43SectionDecision', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: evBase.revision,
    operationId: uuid(106), sectionId: 'p868', status: 'en_revision', observation: '',
  }, authorTok);

  // revB intenta devolver/aprobar p868 -> rechazado (NOT_FOUND)
  const revBAttempt = h.rpc('siac43SectionDecision', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: send868.revision,
    operationId: uuid(107), sectionId: 'p868', status: 'aprobado', observation: '',
  }, revBTok);
  assert.equal(revBAttempt.ok, false);
  assert.equal(revBAttempt.error.code, 'NOT_FOUND');

  // Observación (a): getReport excluye p868 de writableSectionIds y evidenceWritableSectionIds
  const repLocked = h.rpcOk('getReport', { reportId: rep.id }, authorTok);
  assert.equal(repLocked.capabilities.writableSectionIds.includes('p868'), false);
  assert.equal(repLocked.capabilities.evidenceWritableSectionIds.includes('p868'), false);
  const sec868Dto = repLocked.sections.find(s => s.id === 'p868');
  assert.equal(sec868Dto.canEdit, false);
  assert.equal(sec868Dto.canDirectEdit, false);

  // Observación (a): evidenceLink, evidenceUpload (blob), evidenceAttach en p868 ('en_revision') -> CONFLICT
  const blkLink = h.rpc('evidenceLink', {
    programId: progId, reportId: rep.id, editionId: wf.editionId, expectedRevision: send868.revision,
    operationId: uuid(108), title: 'Link bloqueado', url: 'https://ucc.edu.co/blk', sectionIds: ['p868'],
  }, authorTok);
  assert.equal(blkLink.ok, false);
  assert.equal(blkLink.error.code, 'CONFLICT');

  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf8');
  const blkBlob = h.rpc('evidenceUpload', {
    command: {
      programId: progId, reportId: rep.id, editionId: wf.editionId, expectedRevision: send868.revision,
      operationId: uuid(109), title: 'Blob bloqueado', sectionIds: ['p868'],
    },
    fileName: 'soporte.pdf',
    mimeType: 'application/pdf',
    base64: pdfBytes.toString('base64'),
  }, authorTok);
  assert.equal(blkBlob.ok, false);
  assert.equal(blkBlob.error.code, 'CONFLICT');

  const blkAttach = h.rpc('evidenceAttach', {
    programId: progId, reportId: rep.id, editionId: wf.editionId, expectedRevision: send868.revision,
    operationId: uuid(110), evidenceId: evBaseItem.evidenceId, versionId: evBaseVer, sectionIds: ['p868'],
  }, authorTok);
  assert.equal(blkAttach.ok, false);
  assert.equal(blkAttach.error.code, 'CONFLICT');

  // Observación (a): siac42WordPreview / siac42WordConfirm en p868 ('en_revision') -> CONFLICT
  const docxBase64 = docx({ body: wordPara('Texto Word bloqueado') }).toString('base64');
  const blkWordPrev = h.rpc('siac42WordPreview', {
    programId: progId, reportId: rep.id, editionId: wf.editionId, sectionId: 'p868', base64: docxBase64,
  }, authorTok);
  assert.equal(blkWordPrev.ok, false);
  assert.equal(blkWordPrev.error.code, 'CONFLICT');

  // También si obtenemos un previewProof antes de enviar a revisión y luego intentamos siac42WordConfirm tras enviar -> CONFLICT
  const wordPrev959 = h.rpcOk('siac42WordPreview', {
    programId: progId, reportId: rep.id, editionId: wf.editionId, sectionId: 'p959', base64: docxBase64,
  }, authorTok);
  const send959 = h.rpcOk('siac43SectionDecision', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: send868.revision,
    operationId: uuid(111), sectionId: 'p959', status: 'en_revision', observation: '',
  }, authorTok);
  const blkWordConf = h.rpc('siac42WordConfirm', {
    programId: progId, reportId: rep.id, editionId: wf.editionId, sectionId: 'p959', base64: docxBase64,
    mode: 'append', expectedRevision: send959.revision, expectedSectionRevision: wordPrev959.expectedSectionRevision,
    digest: wordPrev959.digest, previewProof: wordPrev959.previewProof, operationId: uuid(112),
  }, authorTok);
  assert.equal(blkWordConf.ok, false);
  assert.equal(blkWordConf.error.code, 'CONFLICT');

  // Observación (a): siac42ChartPreview / siac42ChartInsert en sección bloqueada -> CONFLICT
  const blkChartPrev = h.rpc('siac42ChartPreview', {
    programId: progId, reportId: rep.id, editionId: wf.editionId, expectedRevision: send959.revision,
    sectionId: 'p868', anchorId: 'p868', revision: sc1.sectionRevision,
    kind: 'bar', source: { kind: 'manual', headers: ['Año', 'Valor'], rows: [['2025', 10], ['2026', 20]] },
    columns: { label: 0, series: [{ column: 1, label: 'Valor' }] },
  }, authorTok);
  assert.equal(blkChartPrev.ok, false);
  assert.equal(blkChartPrev.error.code, 'CONFLICT');

  const blkChartIns = h.rpc('siac42ChartInsert', {
    programId: progId, reportId: rep.id, editionId: wf.editionId, expectedRevision: send959.revision,
    operationId: uuid(113), sectionId: 'p868', anchorId: 'p868', revision: sc1.sectionRevision,
    kind: 'bar', source: { kind: 'manual', headers: ['Año', 'Valor'], rows: [['2025', 10], ['2026', 20]] },
    columns: { label: 0, series: [{ column: 1, label: 'Valor' }] },
  }, authorTok);
  assert.equal(blkChartIns.ok, false);
  assert.equal(blkChartIns.error.code, 'CONFLICT');

  // Probar también cuando anchorId está en_revision aunque sectionId sea otra sección editable (cuando tabla ancla a padre p868)
  if (tableTarget && tableAnchorId === 'p868' && tableTarget.id !== 'p868') {
    const blkAnchorChart = h.rpc('siac42ChartPreview', {
      programId: progId, reportId: rep.id, editionId: wf.editionId, expectedRevision: send959.revision,
      sectionId: tableTarget.id, anchorId: 'p868', revision: tableTarget.revision,
      kind: 'bar', source: { kind: 'table', tableId: tableTarget.tableTemplates[0].id },
      columns: { label: 0, series: [{ column: 1, label: 'Valor' }] },
    }, authorTok);
    assert.equal(blkAnchorChart.ok, false);
    assert.equal(blkAnchorChart.error.code, 'CONFLICT');
  }

  // Revisor A legítimo aprueba p868 -> sigue bloqueado en 'aprobado'; devuelve p959 -> requiere_ajustes -> se desbloquea
  const appr868 = h.rpcOk('siac43SectionDecision', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: send959.revision,
    operationId: uuid(114), sectionId: 'p868', status: 'aprobado', observation: 'Aprobado',
  }, revATok);
  const blkApprLink = h.rpc('evidenceLink', {
    programId: progId, reportId: rep.id, editionId: wf.editionId, expectedRevision: appr868.revision,
    operationId: uuid(115), title: 'Link en aprobado', url: 'https://ucc.edu.co/ap', sectionIds: ['p868'],
  }, authorTok);
  assert.equal(blkApprLink.ok, false);
  assert.equal(blkApprLink.error.code, 'CONFLICT');

  const ret959 = h.rpcOk('siac43SectionDecision', {
    reportId: rep.id, editionId: wf.editionId, expectedRevision: appr868.revision,
    operationId: uuid(116), sectionId: 'p959', status: 'requiere_ajustes', observation: 'Agregar gráfico',
  }, revATok);
  const chartOk959 = h.rpcOk('siac42ChartInsert', {
    programId: progId, reportId: rep.id, editionId: wf.editionId, expectedRevision: ret959.revision,
    operationId: uuid(117), sectionId: 'p959', anchorId: 'p959', revision: sc2.sectionRevision,
    kind: 'bar', source: { kind: 'manual', headers: ['Año', 'Valor'], rows: [['2025', 10], ['2026', 20]] },
    columns: { label: 0, series: [{ column: 1, label: 'Valor' }] },
  }, authorTok);
  assert.ok(chartOk959.chartId);

  // Observación (b): actualización vía Excel sincroniza principal.fullName = change.name
  const { siac42UsersExcel_ } = (() => {
    const excelCtx = vm.createContext({});
    vm.runInContext(readFileSync(path.join(DOCS_DIR, 'Siac42UsersExcel.gs'), 'utf8'), excelCtx);
    return excelCtx;
  })();
  // Usamos el adapter de Siac42UsersExcel mediante siac42UsersTemplate + un workbook sintético mínimo
  const tpl = h.rpcOk('siac42UsersTemplate', {}, founder.token);
  assert.ok(tpl.base64);

  // Construimos un xlsx válido modificando el nombre de Autor Inicial -> Autor Actualizado Excel usando siac42UsersExcel_?
  // Más directo: leemos la tabla actual con siac43UsersList y ejecutamos el gateway siac42UsersPreview / siac42UsersApply
  // con un archivo XLSX mínimo generado con el helper de prueba siac42-excel-gateway si existe, o construyendo el XML de la plantilla
  // Reemplazando la hoja en el zip de tpl.base64:
  const { zipFromBytes, buildUpdatedRosterXlsx } = (() => {
    // Reutilizamos las funciones de Siac42UsersExcel.gs para leer/escribir o construir el xlsx
    return {
      buildUpdatedRosterXlsx(email, newName, role, scope) {
        const wsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Nombre</t></is></c>
      <c r="B1" t="inlineStr"><is><t>Correo</t></is></c>
      <c r="C1" t="inlineStr"><is><t>Roles</t></is></c>
      <c r="D1" t="inlineStr"><is><t>Programa (ID)</t></is></c>
      <c r="E1" t="inlineStr"><is><t>Informe (ID)</t></is></c>
      <c r="F1" t="inlineStr"><is><t>Sección (ID)</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>${newName}</t></is></c>
      <c r="B2" t="inlineStr"><is><t>${email}</t></is></c>
      <c r="C2" t="inlineStr"><is><t>${role}</t></is></c>
      <c r="D2" t="inlineStr"><is><t>${scope.programId}</t></is></c>
      <c r="E2" t="inlineStr"><is><t>${scope.reportId}</t></is></c>
      <c r="F2" t="inlineStr"><is><t>${scope.sectionId}</t></is></c>
    </row>
  </sheetData>
</worksheet>`;
        const wbXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Usuarios" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;
        const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;
        const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`;
        const ct = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`;
        return makeMinimalZip([
          { name: '[Content_Types].xml', text: ct },
          { name: '_rels/.rels', text: rels },
          { name: 'xl/workbook.xml', text: wbXml },
          { name: 'xl/_rels/workbook.xml.rels', text: wbRels },
          { name: 'xl/worksheets/sheet1.xml', text: wsXml },
        ]).toString('base64');
      },
    };
  })();

  const xlsxBase64 = buildUpdatedRosterXlsx(
    'autor.obs@gmail.com',
    'Autor Actualizado Por Excel',
    'author',
    { programId: progId, reportId: rep.id, sectionId: 'p868' }
  );
  const xlPrev = h.rpcOk('siac42UsersPreview', { fileName: 'padron.xlsx', base64: xlsxBase64 }, founder.token);
  assert.equal(xlPrev.canApply, true, `Excel preview debe ser aplicable: ${JSON.stringify(xlPrev)}`);
  assert.equal(xlPrev.rows[0].status, 'existing');
  const xlApply = h.rpcOk('siac42UsersApply', { previewId: xlPrev.previewId, reviewed: true }, founder.token);
  assert.equal(xlApply.updated, 1);

  const usersAfterXl = h.rpcOk('siac43UsersList', {}, founder.token);
  const updatedAuthor = usersAfterXl.principals.find(p => p.email === 'autor.obs@gmail.com');
  assert.equal(updatedAuthor.fullName, 'Autor Actualizado Por Excel');
  assert.equal(updatedAuthor.name, 'Autor Actualizado Por Excel');
  const authorFreshTok = h.loginDirect('autor.obs@gmail.com', 'sub-a-obs').session;
  const wsAuthorAfterXl = h.rpcOk('siac43MyWorkspace', {}, authorFreshTok);
  assert.equal(wsAuthorAfterXl.profile.fullName, 'Autor Actualizado Por Excel');
});

test('Un informe archivado después de preparar Word y gráficos ya no admite esas vistas ni escrituras', () => {
  const h = createGovernanceHarness();
  const owner = h.bootstrapFounder();
  h.rpcOk('syncPrograms', {}, owner.token);
  const programId = 'prog-fe7aa937d845b3bd0dead710';
  const { id: reportId } = h.rpcOk('createReport', {
    programId, macrostructureId: 'alta-2025', title: 'Informe sintético para archivo', period: '2026-2', reportYear: 2026,
  }, owner.token);
  const sectionId = 'p868';
  const invite = (suffix, scope) => {
    const email = `archivo.${suffix}@gmail.com`;
    const { principalId } = h.rpcOk('siac43UserInvite', {
      requestId: `archivo-${suffix}`, email, fullName: `Fixture ${suffix}`, areaId: 'PLA',
      grants: [{ programId, reportId, ...scope }],
    }, owner.token);
    return { principalId, token: h.loginDirect(email, `sub-archivo-${suffix}`).session };
  };
  const reviewer = invite('revisor', { role: 'reviewer' });
  invite('aprobador', { role: 'approver' });
  const author = invite('autor', { role: 'author', sectionId });
  const { editionId, revision } = h.rpcOk('workflowActivate', {
    programId, reportId, reviewerId: reviewer.principalId, operationId: uuid(520),
  }, owner.token);
  const assigned = h.rpcOk('siac43AssignMatrix', {
    reportId, editionId, expectedRevision: revision, operationId: uuid(521),
    assignments: [{ sectionId, assignees: [author.principalId], dueDate: '2027-04-01', areaId: 'D ING', aspectIds: ['ASP-01'] }],
  }, owner.token);

  const word = { programId, reportId, editionId, sectionId, base64: docx({ body: wordPara('Texto sintético') }).toString('base64') };
  const preview = h.rpcOk('siac42WordPreview', word, author.token);
  const chart = {
    programId, reportId, editionId, sectionId, anchorId: sectionId, revision: preview.expectedSectionRevision,
    expectedRevision: assigned.revision, kind: 'bar',
    source: { kind: 'manual', headers: ['Año', 'Valor'], rows: [['2025', 10], ['2026', 20]] },
    columns: { label: 0, series: [{ column: 1, label: 'Valor' }] },
  };
  h.rpcOk('siac42ChartPreview', chart, author.token);
  h.rpcOk('siac43ReportArchive', {
    reportId, action: 'archive', operationId: uuid(522), reason: 'Archivo sintético para la prueba.',
  }, owner.token);
  const journal = () => h.ctx.siacGmailRuntime_().journalTransaction(events => plain(events));
  const before = journal();
  for (const [action, payload] of [
    ['siac42WordPreview', word],
    ['siac42ChartPreview', chart],
    ['siac42WordConfirm', {
      ...word, mode: 'append', operationId: uuid(523), expectedRevision: preview.expectedRevision,
      expectedSectionRevision: preview.expectedSectionRevision, digest: preview.digest, previewProof: preview.previewProof,
    }],
    ['siac42ChartInsert', { ...chart, operationId: uuid(524) }],
  ]) {
    const response = h.rpc(action, payload, author.token);
    assert.equal(response.error?.code, 'NOT_FOUND', action);
  }
  assert.deepEqual(journal(), before);
});

test('7) Auto-actualización de permisos (siac43UserUpdate) rota sesión atómicamente y editorRecoverOwner sobre pending limpia intendedGrants/admission impidiendo restore sin sub', () => {
  // a) siac43UserUpdate sobre sí mismo rota nextSession/nextExpiresAt e invalida el token previo
  const h = createGovernanceHarness();
  const founder = h.bootstrapFounder();
  h.rpcOk('syncPrograms', {}, founder.token);
  const progId = 'prog-fe7aa937d845b3bd0dead710';

  const selfUpd = h.rpcOk('siac43UserUpdate', {
    requestId: 'self-upd-1',
    principalId: founder.founderId,
    fullName: 'Fundador Con Coordinación',
    areaId: 'PLA',
    grants: [{ role: 'owner_admin' }, { role: 'coordination', programId: progId }],
  }, founder.token);
  assert.match(selfUpd.nextSession, /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
  assert.ok(Number.isSafeInteger(selfUpd.nextExpiresAt) && selfUpd.nextExpiresAt > h.state.now);

  const oldSelfRes = h.rpc('siac43MyWorkspace', {}, founder.token);
  assert.equal(oldSelfRes.ok, false);
  assert.equal(oldSelfRes.error.code, 'UNAUTHENTICATED');

  const wsSelfRotated = h.rpcOk('siac43MyWorkspace', {}, selfUpd.nextSession);
  assert.equal(wsSelfRotated.profile.isOwnerAdmin, true);
  assert.equal(wsSelfRotated.profile.scopeCapabilities.coordinate, true);

  // b) editorRecoverOwner sobre fundador pendiente (sin identity.sub) limpia intendedGrants/admission y restore rechaza sin sub
  const h2 = createGovernanceHarness();
  const legacyAdm = h2.bootstrapLegacyAdmin('admin.inicial@gmail.com', 'sub-admin-inicial');
  const backupAdmin = h2.rpcOk('siac43UserInvite', {
    requestId: 'rec-pend-inv-backup',
    email: 'backup.owner@gmail.com',
    fullName: 'Backup Bound',
    areaId: 'PLA',
    grants: [{ role: 'admin' }],
  }, legacyAdm.token);
  const backupTok = h2.loginDirect('backup.owner@gmail.com', 'sub-backup-owner').session;
  assert.ok(backupTok);

  // Migrar al fundador (queda en status: 'pending', sin identity.sub)
  const mig = h2.ctx.siac43MigrateFounderFromEditor_({
    requestId: 'rec-pend-migrate',
    email: h2.props.get('SIAC_GMAIL_FOUNDER_EMAIL'),
    fullName: 'Fundador Pendiente',
  });
  assert.ok(mig.principalId);

  // Pausar y recuperar propiedad hacia backupAdmin mientras el fundador sigue pending
  h2.props.set('SIAC_GMAIL_ENABLED', 'false');
  const rec = h2.ctx.siac43RecoverOwnerFromEditor_({
    requestId: 'rec-pend-recover',
    targetPrincipalId: backupAdmin.principalId,
    reason: 'Fundador no completó primer ingreso y se reasigna titularidad',
  });
  assert.equal(rec.principalId, backupAdmin.principalId);

  h2.props.set('SIAC_GMAIL_ENABLED', 'true');
  const backupOwnerTok = h2.loginDirect('backup.owner@gmail.com', 'sub-backup-owner').session;
  const usersAfterRec = h2.rpcOk('siac43UsersList', {}, backupOwnerTok);
  const prevFounderDto = usersAfterRec.principals.find(p => p.id === mig.principalId);
  assert.equal(prevFounderDto.status, 'suspended');
  assert.deepEqual(prevFounderDto.intendedGrants, []);
  assert.deepEqual(prevFounderDto.grants, []);

  // restore debe rechazar al ex-fundador suspendido sin identity.sub
  const restoreRes = h2.rpc('siac43UserToggle', {
    requestId: 'restore-no-sub',
    principalId: mig.principalId,
    action: 'restore',
  }, backupOwnerTok);
  assert.equal(restoreRes.ok, false);
});
