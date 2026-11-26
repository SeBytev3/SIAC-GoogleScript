'use strict';

const assert = require('node:assert/strict');
const { createHash, createHmac } = require('node:crypto');

const legacy = 'SIAC_EVENTS';
const tail = 'SIAC_EVENTS_V4';
const claimsTab = 'SIAC_DRIVE_CLAIMS';
const folderMime = 'application/vnd.google-apps.folder';
const docMime = 'application/vnd.google-apps.document';
const token = 'offline-token-not-a-credential';
const signed = bytes => Array.from(bytes, byte => byte << 24 >> 24);
const clone = value => JSON.parse(JSON.stringify(value));
const missing = id => Object.assign(new Error(`recurso privado no disponible: ${id}`), { code: 404 });
const names = keys => Object.fromEntries(keys.map(key => [key, key]));

// Only service edges are doubled; both Sheets repositories share one workbook,
// one script lock and one namespace of developer metadata IDs.
function workspaceFixture({ actors, policy, exportFiles }) {
  const config = {
    spreadsheetId: 'offline-private-spreadsheet', journalId: 'offline-private-journal',
    evidenceFolderId: 'offline-private-evidence-folder', docsFolderId: 'offline-private-docs-folder',
    ownerEmail: 'owner@workspace.example', secret: 'ab'.repeat(32)
  };
  const props = {
    SIAC_WORKSPACE_V4_ENABLED: 'true', SIAC_GOOGLE_EXPORT_ENABLED: 'true',
    SIAC_WORKSPACE_DOMAIN: 'workspace.example', SIAC_ACTORS_JSON: JSON.stringify(actors),
    SIAC_WORKSPACE_POLICY_JSON: JSON.stringify(policy), SIAC_WORKSPACE_OWNER_EMAIL: config.ownerEmail,
    SIAC_SPREADSHEET_ID: config.spreadsheetId, SIAC_WORKSPACE_JOURNAL_ID: config.journalId,
    SIAC_WORKSPACE_EVIDENCE_FOLDER_ID: config.evidenceFolderId, SIAC_WORKSPACE_DOCS_FOLDER_ID: config.docsFolderId,
    SIAC_WORKSPACE_SECRET: config.secret
  };
  const sheet = properties => ({ properties: { sheetType: 'GRID', ...properties }, rows: [], protectedRanges: [] });
  let workbook = { sheets: [sheet({
    title: legacy, sheetId: 1, gridProperties: { rowCount: 3000, columnCount: 26 }
  })], metadata: [] };
  const find = title => workbook.sheets.find(s => s.properties.title === title);
  const claims = () => (find(claimsTab)?.rows ?? []).slice(1).map(row => JSON.parse(row.values[0].userEnteredValue.stringValue));
  let active, locked = false, serial = 0, generated = 0, docSerial = 0;
  let loseNextJournalAck = false, lostJournalAcks = 0, onNextMedia;
  const calls = [];
  const outsideLock = () => assert.equal(locked, false, 'Drive/Docs/UrlFetch fuera del lock de Sheets');
  const checkSpreadsheet = id => assert.equal(id, config.spreadsheetId);

  function get(id, options) {
    checkSpreadsheet(id);
    const basics = ({ properties, protectedRanges }) => ({ properties, protectedRanges });
    const sheets = options.ranges ? options.ranges.map(range => {
      const [, title, column, lastRow] = /^([^!]+)!A1:([A-Z])(\d+)$/.exec(range);
      const target = find(title);
      assert.ok(target, range);
      const { sheetId, gridProperties } = target.properties;
      const width = column.charCodeAt(0) - 64;
      assert.ok(+lastRow <= gridProperties.rowCount && width <= gridProperties.columnCount, range);
      const data = { rowData: target.rows.slice(0, Number(lastRow)).map(row =>
        ({ values: row?.values.slice(0, width).map(cell => cell ?? {}) ?? [] })) };
      if (options.fields.includes('rowMetadata')) {
        data.rowMetadata = [];
        for (const entry of workbook.metadata) {
          const r = entry.location.dimensionRange;
          if (r?.sheetId === sheetId && r.startIndex < Number(lastRow)) {
            (data.rowMetadata[r.startIndex] ??= { developerMetadata: [] }).developerMetadata.push(entry);
          }
        }
      } else assert.ok(locked, 'lectura del diario bajo lock');
      return { ...basics(target), data: [data] };
    }) : workbook.sheets.map(basics);
    return clone({ spreadsheetId: id, sheets,
      developerMetadata: workbook.metadata.filter(m => m.location.spreadsheet) });
  }

  function batchUpdate(body, id) {
    checkSpreadsheet(id);
    assert.equal(locked, true, 'toda escritura de Sheets usa script lock');
    const requests = clone(body.requests);
    const next = clone(workbook);
    const byId = id => next.sheets.find(s => s.properties.sheetId === id);
    let journalAppend = false;
    for (const request of requests) {
      if (request.addSheet) {
        const { properties } = request.addSheet;
        assert.ok(!byId(properties.sheetId) && !next.sheets.some(s => s.properties.title === properties.title));
        next.sheets.push(sheet(properties));
      } else if (request.addProtectedRange) {
        const { protectedRange } = request.addProtectedRange;
        byId(protectedRange.range.sheetId).protectedRanges.push(protectedRange);
      } else if (request.createDeveloperMetadata) {
        const { developerMetadata } = request.createDeveloperMetadata;
        assert.ok(!next.metadata.some(m => m.metadataId === developerMetadata.metadataId));
        next.metadata.push(developerMetadata);
      } else if (request.updateCells) {
        const { start, rows, fields } = request.updateCells;
        const target = byId(start.sheetId);
        assert.notEqual(target.properties.title, legacy, 'el prefijo no se puede escribir');
        journalAppend ||= target.properties.title === tail;
        assert.equal(fields, 'userEnteredValue');
        const { rowCount, columnCount } = target.properties.gridProperties;
        const column = start.columnIndex ?? 0;
        assert.ok(start.rowIndex >= 0 && start.rowIndex + rows.length <= rowCount && column >= 0);
        rows.forEach(({ values }, i) => {
          assert.ok(column + values.length <= columnCount);
          const row = target.rows[start.rowIndex + i] ??= { values: [] };
          values.forEach((cell, j) => {
            assert.equal(typeof cell.userEnteredValue.stringValue, 'string');
            row.values[column + j] = cell;
          });
        });
      } else assert.fail('operación de Google Sheets inesperada');
    }
    workbook = next;
    if (journalAppend && loseNextJournalAck) {
      loseNextJournalAck = false;
      lostJournalAcks++;
      throw new Error('respuesta sintética perdida después de aplicar el batch');
    }
    return { spreadsheetId: id, replies: requests.map(() => ({})) };
  }

  const ownerPermission = { type: 'user', role: 'owner', id: 'offline-owner-permission', emailAddress: config.ownerEmail };
  const privateFile = resource => ({
    ...resource, trashed: false, shared: false, ownedByMe: true,
    owners: [{ emailAddress: config.ownerEmail, permissionId: ownerPermission.id }]
  });
  const files = new Map([
    [config.spreadsheetId, privateFile({ id: config.spreadsheetId, mimeType: 'application/vnd.google-apps.spreadsheet' })],
    ...[config.evidenceFolderId, config.docsFolderId].map(id => [id, privateFile({ id, mimeType: folderMime })])
  ]);
  const aclWithReader = new Map();
  const contents = new Map();
  const minted = new Set();
  const documents = new Map();
  const readFile = id => {
    if (!files.has(id)) throw missing(id);
    return files.get(id);
  };
  const paragraph = () => ({ setHeading() { return this; }, setAttributes() { return this; }, editAsText() { return this; } });
  const paragraphs = target => ({
    appendParagraph(text) {
      assert.equal(typeof text, 'string');
      target.push(text);
      return paragraph();
    }
  });
  const response = (mimeType, bytes) => ({
    getResponseCode: () => 200,
    getAllHeaders: () => ({ 'Content-Type': mimeType }),
    getContent: () => signed(bytes)
  });

  const services = {
    PropertiesService: { getScriptProperties: () => ({ getProperty: name => props[name] ?? null }) },
    Session: {
      getActiveUser: () => ({ getEmail: () => active }),
      getEffectiveUser: () => ({ getEmail: () => config.ownerEmail })
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' }, Charset: { UTF_8: 'UTF-8' },
      computeDigest: (algorithm, value) => signed(createHash(algorithm).update(Buffer.from(value)).digest()),
      computeHmacSha256Signature: (message, key) =>
        signed(createHmac('sha256', Buffer.from(key)).update(Buffer.from(message)).digest()),
      newBlob: (value, mimeType, name) => ({
        getBytes: () => signed(Buffer.from(value)), getContentType: () => mimeType, getName: () => name
      }),
      getUuid: () => `20000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`,
      base64Decode: value => signed(Buffer.from(value, 'base64')),
      base64Encode: value => Buffer.from(value).toString('base64')
    },
    LockService: { getScriptLock: () => ({
      tryLock() { if (locked) return false; locked = true; return true; },
      releaseLock() { assert.equal(locked, true); locked = false; }
    }) },
    SpreadsheetApp: { openById(id) {
      checkSpreadsheet(id);
      assert.equal(locked, true);
      return { getSheetByName(title) {
        const s = find(title);
        return s && { getSheetId: () => s.properties.sheetId, getLastRow: () => s.rows.length,
          getLastColumn: () => Math.max(0, ...s.rows.map(row => row.values.length)) };
      } };
    } },
    Sheets: { Spreadsheets: { get, batchUpdate } },
    Drive: {
      Files: {
        get(id, options) {
          outsideLock();
          assert.equal(options.supportsAllDrives, true);
          return clone(readFile(id));
        },
        generateIds(options) {
          outsideLock();
          assert.deepEqual(clone(options), { count: 1, space: 'drive', type: 'files' });
          const id = `offline-private-binary-${++generated}`;
          calls.push(['generate', id]);
          minted.add(id);
          return { ids: [id], space: 'drive' };
        },
        create(resource, blob, options) {
          outsideLock();
          const r = clone(resource);
          const id = r.id ?? `offline-private-native-doc-${++docSerial}`;
          assert.equal(options.fields, 'id');
          assert.ok(!files.has(id), 'no sobrescribe el original');
          if (blob === null) {
            assert.deepEqual(r.parents, [config.docsFolderId]);
            assert.equal(r.mimeType, docMime);
          } else {
            assert.ok(minted.has(id) && claims().some(claim => claim.driveId === id),
              'subida solo después de reservar de manera durable ese ID');
            assert.deepEqual(r.parents, [config.evidenceFolderId]);
            assert.equal(blob.getContentType(), r.mimeType);
            assert.equal(blob.getName(), r.name);
            const bytes = Buffer.from(blob.getBytes());
            r.size = String(bytes.length);
            r.sha256Checksum = createHash('sha256').update(bytes).digest('hex');
            contents.set(id, bytes);
          }
          calls.push(['create', id, r.parents[0]]);
          files.set(id, privateFile({ ...r, id }));
          return { id };
        }
      },
      Permissions: { list(id, options) {
        outsideLock();
        readFile(id);
        assert.equal(options.supportsAllDrives, true);
        const view = options.includePermissionsForView;
        const reader = aclWithReader.get(id);
        calls.push(['acl', id, view]);
        return { permissions: [clone(ownerPermission),
          ...(reader && (!reader.view || reader.view === view) ? [clone(reader)] : [])] };
      } }
    },
    DocumentApp: {
      Attribute: names(['FONT_FAMILY', 'FONT_SIZE', 'FOREGROUND_COLOR', 'BOLD', 'ITALIC']),
      ParagraphHeading: names(['NORMAL', 'TITLE', ...Array.from({ length: 6 }, (_, i) => `HEADING${i + 1}`)]),
      openById(id) {
        outsideLock();
        assert.equal(readFile(id).mimeType, docMime);
        calls.push(['open-doc', id]);
        const doc = { body: [], footer: [], saved: false };
        documents.set(id, doc);
        return {
          getId: () => id,
          getBody: () => ({
            ...paragraphs(doc.body),
            setHeadingAttributes() {},
            appendImage: () => ({ setWidth() { return this; }, setHeight() { return this; } }),
            appendTable: rows => ({
              getCell(i, j) {
                assert.equal(typeof rows[i][j], 'string');
                return { ...paragraph(), setBackgroundColor() { return this; } };
              }
            })
          }),
          addFooter: () => paragraphs(doc.footer),
          saveAndClose: () => { doc.saved = true; }
        };
      }
    },
    ScriptApp: { getOAuthToken: () => token },
    UrlFetchApp: { fetch(url, options) {
      outsideLock();
      const target = new URL(url);
      assert.equal(target.origin, 'https://www.googleapis.com');
      assert.equal(options.method, 'get');
      assert.equal(options.headers.Authorization, `Bearer ${token}`);
      assert.equal(options.followRedirects, false);
      assert.equal(options.muteHttpExceptions, true);
      assert.equal(options.validateHttpsCertificates, true);
      const [, id, exportPath] = /^\/drive\/v3\/files\/([A-Za-z0-9_-]+)(\/export)?$/.exec(target.pathname);
      const file = readFile(id);
      if (exportPath) {
        assert.equal(file.mimeType, docMime);
        assert.equal(documents.get(id)?.saved, true, 'exportar el Doc abierto y guardado');
        const type = target.searchParams.get('mimeType');
        assert.ok(exportFiles.has(type));
        calls.push(['export', id, type]);
        return response(type, exportFiles.get(type));
      }
      assert.equal(target.search, '?alt=media');
      calls.push(['media', id]);
      const hook = onNextMedia;
      onNextMedia = undefined;
      hook?.();
      return response(file.mimeType, contents.get(id));
    } }
  };

  return {
    services, config, documents, claims, calls,
    addReader(id, view) {
      aclWithReader.set(id, view === 'published'
        ? { id: 'offline-published-reader', type: 'anyone', role: 'publishedReader', view }
        : { id: 'offline-extra-reader', type: 'user', role: 'reader', emailAddress: 'extra@workspace.example' });
    },
    removeReader: id => aclWithReader.delete(id),
    session: email => { active = email; },
    onNextMedia: hook => { onNextMedia = hook; },
    fileBytes: id => Buffer.from(contents.get(id)),
    eventCount: () => find(tail).rows.length,
    loseJournalAck: () => { loseNextJournalAck = true; },
    lostJournalAcks: () => lostJournalAcks,
    privateValues: () => [config.spreadsheetId, config.journalId, config.evidenceFolderId, config.docsFolderId,
      config.secret, ownerPermission.id, token, ...minted, ...documents.keys(), ...claims().map(c => c.storageId)]
  };
}

module.exports = { workspaceFixture };
