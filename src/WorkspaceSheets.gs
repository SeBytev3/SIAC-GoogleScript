// Private V4 adapter for a dedicated pilot spreadsheet. Stop all legacy writers
// and manual edits before sealing; a ScriptLock only coordinates this script.
// No automatic initialization, repair, checkpoint, rollover or bin migration.
const SIAC_WORKSPACE_EVENT_CAPACITY_ = 3000;
const SIAC_WORKSPACE_BYTE_CAPACITY_ = 8 * 1024 * 1024; // UTF-8 of JSON.stringify(codec cells) across both tabs.
const SIAC_WORKSPACE_EVENTS_TAB_ = 'SIAC_EVENTS_V4';
const SIAC_WORKSPACE_HEAD_TAB_ = 'SIAC_V4_HEAD';
const SIAC_WORKSPACE_TAIL_COLUMNS_ = 11; // Ordinal, byte count, SHA-256, then up to eight codec cells.
const SIAC_WORKSPACE_METADATA_BASE_ = 1900000000;
const SIAC_WORKSPACE_METADATA_KEY_ = 'siac4';
// Reserve IDs 1900000000..1900003000 (spreadsheet-wide, never reuse/delete).
// Sheets allows 30,000 metadata *characters* per spreadsheet location (key +
// value). One 5-character marker per new event, plus the initial seal, uses
// at most 15,069 characters. Leave that quota free; other metadata consumes it.
const SIAC_WORKSPACE_SHEET_FIELDS_ = 'properties(sheetId,title,sheetType,gridProperties(rowCount,columnCount))';
const SIAC_WORKSPACE_HEAD_KEYS_ = ['v', 'journalId', 'legacyId', 'tailId', 'headId',
  'baseCount', 'baseBytes', 'baseDigest', 'count', 'bytes', 'digest'];

function siacWorkspaceSheetsTransaction_(config, work) {
  const settings = siacWorkspaceJournalConfig_(config);
  return siacWorkspaceWithLock_(() => {
    const snapshot = siacWorkspaceLoadJournal_(settings, false);
    let open = true, attempted = false, repeated = false, staged;
    let result;
    try {
      // The callback owns its view; it cannot mutate the snapshot used for
      // validation or make a later asynchronous append.
      result = work(JSON.parse(JSON.stringify(snapshot.events)), event => {
        if (!open) throw new Error('La transacción de Sheets está cerrada.');
        if (attempted) {
          repeated = true;
          throw new Error('Solo se permite un evento por transacción.');
        }
        attempted = true;
        siacRequireEventCapacity_(snapshot.events, settings.eventCapacity);
        const cells = siacEventToRow_(event);
        const encoded = JSON.stringify(cells);
        const bytes = siacWorkspaceUtf8Bytes_(encoded);
        siacWorkspaceRequireBytes_(snapshot.head.bytes + bytes);
        siacWorkspaceValidateReplay_([...snapshot.events, siacWorkspaceDecodeEvent_(cells)]);
        const ordinal = snapshot.head.count + 1;
        const digest = siacWorkspaceRowDigest_(snapshot.head.digest, ordinal, encoded);
        staged = { ordinal, bytes, digest, cells };
      });
    } finally {
      open = false;
    }
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).catch(() => {}); // No detached rejection after rejecting this callback.
      throw new Error('La transacción de Sheets debe ser síncrona.');
    }
    if (repeated) throw new Error('Solo se permite un evento por transacción.');
    if (staged) {
      const { head } = snapshot;
      const { ordinal, bytes, digest, cells } = staged;
      const next = { ...head, count: ordinal, bytes: head.bytes + bytes, digest };
      siacWorkspaceWriteBatch_(settings, [
        siacWorkspaceMetadataRequest_(ordinal, ''),
        siacWorkspaceCellsRequest_(head.tailId, ordinal - head.baseCount - 1, [
          String(ordinal), String(bytes), digest, ...cells
        ]),
        siacWorkspaceCellsRequest_(head.headId, 0, [JSON.stringify(next)])
      ], observed => observed.digests[ordinal - observed.head.baseCount - 1] === digest);
    }
    return result;
  });
}

// Operator-only entry point: requires SIAC_EVENTS to exist, even if empty.
// A second call validates the existing journal and returns its current summary.
function siacWorkspaceInitializeJournal_(config, beforeInitialBatch) {
  const settings = siacWorkspaceJournalConfig_(config);
  return siacWorkspaceWithLock_(() => {
    const snapshot = siacWorkspaceLoadJournal_(settings, true);
    if (snapshot.head) return siacWorkspaceJournalSummary_(snapshot.head);
    const usedIds = new Set(snapshot.sheets.map(sheet => sheet.sheetId));
    const nextId = () => {
      let id = 1;
      while (usedIds.has(id)) id++;
      usedIds.add(id);
      return id;
    };
    const { base } = snapshot;
    const head = {
      v: 4, journalId: settings.journalId, legacyId: snapshot.legacyId, tailId: nextId(), headId: nextId(),
      baseCount: base.count, baseBytes: base.bytes, baseDigest: base.digest,
      count: base.count, bytes: base.bytes, digest: base.digest
    };
    const addSheet = (sheetId, title, rowCount, columnCount) =>
      ({ addSheet: { properties: { sheetId, title, gridProperties: { rowCount, columnCount } } } });
    const seal = siacWorkspaceSeal_(settings, head);
    // Check the editor setup guard under this lock, after remote discovery.
    beforeInitialBatch?.();
    const observed = siacWorkspaceWriteBatch_(settings, [
      siacWorkspaceMetadataRequest_(0, seal),
      addSheet(head.tailId, SIAC_WORKSPACE_EVENTS_TAB_, SIAC_WORKSPACE_EVENT_CAPACITY_, SIAC_WORKSPACE_TAIL_COLUMNS_),
      addSheet(head.headId, SIAC_WORKSPACE_HEAD_TAB_, 1, 1),
      siacWorkspaceCellsRequest_(head.headId, 0, [JSON.stringify(head)])
    ], current => siacWorkspaceSeal_(settings, current.head) === seal);
    return siacWorkspaceJournalSummary_(observed ? observed.head : head);
  });
}

function siacWorkspaceJournalSummary_(head) {
  return { baseCount: head.baseCount, eventCount: head.count, eventBytes: head.bytes, headDigest: head.digest };
}

function siacWorkspaceJournalConfig_(config) {
  const { spreadsheetId, journalId, eventCapacity = SIAC_WORKSPACE_EVENT_CAPACITY_ } = config ?? {};
  const isId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  if (!isId(spreadsheetId) || !isId(journalId) || !Number.isSafeInteger(eventCapacity) ||
      eventCapacity < 1 || eventCapacity > SIAC_WORKSPACE_EVENT_CAPACITY_) {
    throw new Error('Configuración inválida del registro de Sheets V4.');
  }
  return { spreadsheetId, journalId, eventCapacity };
}

function siacWorkspaceWithLock_(work) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) siacFail_('BUSY', 'El piloto está ocupado. Intente de nuevo.');
  try {
    return work();
  } finally {
    lock.releaseLock();
  }
}

function siacWorkspaceLoadJournal_(settings, allowUninitialized) {
  const { spreadsheetId } = settings;
  // Discover and recover through fresh Sheets API reads, never through
  // SpreadsheetApp's write cache. SpreadsheetApp only bounds the frozen prefix.
  const discovery = Sheets.Spreadsheets.get(spreadsheetId, { fields: `sheets(${SIAC_WORKSPACE_SHEET_FIELDS_})` });
  const sheets = (discovery.sheets ?? []).map(sheet => sheet.properties);
  const legacy = sheets.find(sheet => sheet.title === SIAC_SHEET_NAME_);
  const tail = sheets.find(sheet => sheet.title === SIAC_WORKSPACE_EVENTS_TAB_);
  const headSheet = sheets.find(sheet => sheet.title === SIAC_WORKSPACE_HEAD_TAB_);
  if (!legacy || legacy.sheetType !== 'GRID' || Boolean(tail) !== Boolean(headSheet)) {
    throw new Error('Pestañas inesperadas en el registro de Sheets V4.');
  }
  if (!tail && !allowUninitialized) throw new Error('Registro de Sheets V4 sin inicializar.');
  if (tail) {
    siacWorkspaceCheckGrid_(tail, SIAC_WORKSPACE_EVENT_CAPACITY_, SIAC_WORKSPACE_TAIL_COLUMNS_);
    siacWorkspaceCheckGrid_(headSheet, 1, 1);
  }
  const frozen = SpreadsheetApp.openById(spreadsheetId).getSheetByName(SIAC_SHEET_NAME_);
  if (!frozen || frozen.getSheetId() !== legacy.sheetId) siacWorkspaceIntegrity_();
  const baseCount = frozen.getLastRow();
  const baseWidth = frozen.getLastColumn();
  if (baseCount > SIAC_MAX_EVENTS_ || baseWidth > SIAC_MAX_EVENT_CELLS_) siacWorkspaceIntegrity_();
  const range = (title, height, width) => `${title}!A1:${String.fromCharCode(64 + width)}${height}`;
  const legacyRange = range(SIAC_SHEET_NAME_, Math.max(baseCount, 1), Math.max(baseWidth, 1));
  const ranges = tail ? [legacyRange, range(SIAC_WORKSPACE_EVENTS_TAB_, SIAC_WORKSPACE_EVENT_CAPACITY_, SIAC_WORKSPACE_TAIL_COLUMNS_),
    range(SIAC_WORKSPACE_HEAD_TAB_, 1, 1)] : [legacyRange];
  // One snapshot of continuation, head and fencing markers even if an older
  // RPC outlives the ScriptLock; separately reading those could mix revisions.
  const read = Sheets.Spreadsheets.get(spreadsheetId, {
    ranges,
    fields: 'developerMetadata(metadataId,metadataKey,metadataValue,visibility,location),' +
      `sheets(${SIAC_WORKSPACE_SHEET_FIELDS_},data(startRow,startColumn,rowData(values(userEnteredValue))))`
  });
  if (read.sheets?.length !== ranges.length) siacWorkspaceIntegrity_();
  const rows = property => siacWorkspaceRows_(read.sheets, property);
  const markers = siacWorkspaceMarkers_(read.developerMetadata ?? []);
  const events = [];
  let digest = siacWorkspaceSha256_(JSON.stringify(['siac4', spreadsheetId, settings.journalId, legacy.sheetId]));
  let bytes = 0;
  const prefixRows = rows(legacy);
  if (prefixRows.length !== baseCount) siacWorkspaceIntegrity_();
  for (let i = 0; i < baseCount; i++) {
    const cells = prefixRows[i];
    const encoded = JSON.stringify(cells);
    bytes += siacWorkspaceUtf8Bytes_(encoded);
    siacWorkspaceRequireBytes_(bytes);
    events.push(siacWorkspaceDecodeEvent_(cells));
    digest = siacWorkspaceRowDigest_(digest, i + 1, encoded);
  }
  if (!tail) {
    if (markers.size !== 0) siacWorkspaceIntegrity_();
    siacWorkspaceValidateReplay_(events);
    return { sheets, legacyId: legacy.sheetId, base: { count: baseCount, bytes, digest } };
  }
  const headRows = rows(headSheet);
  if (headRows.length !== 1 || headRows[0].length !== 1) siacWorkspaceIntegrity_();
  const head = siacWorkspaceParse_(headRows[0][0]);
  if (!siacHasOnlyFields_(head, SIAC_WORKSPACE_HEAD_KEYS_) || head.v !== 4 || head.journalId !== settings.journalId ||
      head.legacyId !== legacy.sheetId || head.tailId !== tail.sheetId || head.headId !== headSheet.sheetId ||
      head.baseCount !== baseCount || head.baseBytes !== bytes || head.baseDigest !== digest ||
      !Number.isSafeInteger(head.count) || head.count < baseCount || head.count > SIAC_WORKSPACE_EVENT_CAPACITY_ ||
      !Number.isSafeInteger(head.bytes) || head.bytes < bytes || head.bytes > SIAC_WORKSPACE_BYTE_CAPACITY_ ||
      markers.size !== head.count - baseCount + 1 || markers.get(0) !== siacWorkspaceSeal_(settings, head)) {
    siacWorkspaceIntegrity_();
  }
  const tailRows = rows(tail);
  if (tailRows.length !== head.count - baseCount) siacWorkspaceIntegrity_();
  const digests = [];
  for (let i = 0; i < tailRows.length; i++) {
    const [storedOrdinal, storedBytes, storedDigest, ...cells] = tailRows[i];
    const ordinal = baseCount + i + 1;
    const encoded = JSON.stringify(cells);
    const rowBytes = siacWorkspaceUtf8Bytes_(encoded);
    bytes += rowBytes;
    siacWorkspaceRequireBytes_(bytes);
    digest = siacWorkspaceRowDigest_(digest, ordinal, encoded);
    if (storedOrdinal !== String(ordinal) || storedBytes !== String(rowBytes) ||
        storedDigest !== digest || markers.get(ordinal) !== '') siacWorkspaceIntegrity_();
    const event = siacWorkspaceDecodeEvent_(cells);
    if (JSON.stringify(siacEventToRow_(event)) !== encoded) siacWorkspaceIntegrity_();
    events.push(event);
    digests.push(digest);
  }
  if (head.bytes !== bytes || head.digest !== digest) siacWorkspaceIntegrity_();
  siacWorkspaceValidateReplay_(events);
  return { head, events, digests };
}

function siacWorkspaceRows_(sheets, expected) {
  const sheet = sheets.find(item => item.properties?.title === expected.title);
  const actual = sheet?.properties;
  const grid = expected.gridProperties;
  if (actual?.sheetId !== expected.sheetId) siacWorkspaceIntegrity_();
  siacWorkspaceCheckGrid_(actual, grid.rowCount, grid.columnCount);
  if (!sheet.data?.length) return [];
  const [data] = sheet.data;
  if (sheet.data.length !== 1 || (data.startRow ?? 0) !== 0 || (data.startColumn ?? 0) !== 0) {
    siacWorkspaceIntegrity_();
  }
  const rows = (data.rowData ?? []).map(row => {
    const cells = (row.values ?? []).map(cell => {
      const value = cell.userEnteredValue;
      if (value === undefined) return '';
      if (typeof value.stringValue !== 'string') siacWorkspaceIntegrity_();
      return value.stringValue;
    });
    while (cells.length && cells[cells.length - 1] === '') cells.pop();
    return cells;
  });
  while (rows.length && rows[rows.length - 1].length === 0) rows.pop();
  return rows;
}

function siacWorkspaceCheckGrid_(sheet, rows, columns) {
  if (sheet?.sheetType !== 'GRID' || sheet.gridProperties?.rowCount !== rows ||
      sheet.gridProperties?.columnCount !== columns) siacWorkspaceIntegrity_();
}

function siacWorkspaceMarkers_(metadata) {
  const markers = new Map();
  for (const marker of metadata) {
    const ordinal = marker.metadataId - SIAC_WORKSPACE_METADATA_BASE_;
    const reserved = Number.isSafeInteger(ordinal) && ordinal >= 0 && ordinal <= SIAC_WORKSPACE_EVENT_CAPACITY_;
    if (!reserved && marker.metadataKey !== SIAC_WORKSPACE_METADATA_KEY_) continue;
    if (!reserved || marker.metadataKey !== SIAC_WORKSPACE_METADATA_KEY_ || marker.visibility !== 'DOCUMENT' ||
        marker.location?.spreadsheet !== true || markers.has(ordinal)) siacWorkspaceIntegrity_();
    markers.set(ordinal, marker.metadataValue ?? '');
  }
  return markers;
}

function siacWorkspaceDecodeEvent_(cells) {
  let event;
  if (!cells.length || cells.length > SIAC_MAX_EVENT_CELLS_) siacWorkspaceIntegrity_();
  try {
    event = siacEventFromRow_(cells);
  } catch (_) {
    siacWorkspaceIntegrity_();
  }
  if (!siacHasOnlyFields_(event, ['v', 'id', 'at', 'actor', 'action', 'data']) ||
      !siacHasOnlyFields_(event.actor, ['email', 'role'])) siacWorkspaceIntegrity_();
  return event;
}

function siacWorkspaceValidateReplay_(events) {
  try {
    siacReplay_(events);
  } catch (_) {
    siacWorkspaceIntegrity_();
  }
}

function siacWorkspaceParse_(value) {
  try {
    return JSON.parse(value);
  } catch (_) {
    siacWorkspaceIntegrity_();
  }
}

function siacWorkspaceRowDigest_(previous, ordinal, encodedCells) {
  return siacWorkspaceSha256_(`${previous}:${ordinal}:${encodedCells}`);
}

function siacWorkspaceSeal_(settings, head) {
  return siacWorkspaceSha256_(JSON.stringify([head.v, settings.spreadsheetId, head.journalId,
    head.legacyId, head.tailId, head.headId, head.baseCount, head.baseBytes, head.baseDigest]));
}

function siacWorkspaceSha256_(text) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8)
    .map(byte => (byte & 255).toString(16).padStart(2, '0')).join('');
}

function siacWorkspaceUtf8Bytes_(text) {
  let bytes = 0;
  for (const character of text) {
    const code = character.codePointAt(0);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

function siacWorkspaceRequireBytes_(bytes) {
  if (bytes > SIAC_WORKSPACE_BYTE_CAPACITY_) {
    siacFail_('LIMIT_REACHED', 'El registro de Sheets V4 alcanzó su límite de bytes.');
  }
}

function siacWorkspaceIntegrity_() {
  throw new Error('Integridad inválida en el registro de Sheets V4.');
}

function siacWorkspaceMetadataRequest_(ordinal, value) {
  return { createDeveloperMetadata: { developerMetadata: {
    metadataId: SIAC_WORKSPACE_METADATA_BASE_ + ordinal, metadataKey: SIAC_WORKSPACE_METADATA_KEY_,
    ...(value ? { metadataValue: value } : {}), location: { spreadsheet: true }, visibility: 'DOCUMENT'
  } } };
}

function siacWorkspaceCellsRequest_(sheetId, rowIndex, cells) {
  return { updateCells: {
    start: { sheetId, rowIndex, columnIndex: 0 }, fields: 'userEnteredValue',
    rows: [{ values: cells.map(stringValue => ({ userEnteredValue: { stringValue } })) }]
  } };
}

function siacWorkspaceWriteBatch_(settings, requests, confirms) {
  try {
    Sheets.Spreadsheets.batchUpdate({ requests }, settings.spreadsheetId);
  } catch (_) {
    try {
      const observed = siacWorkspaceLoadJournal_(settings, false);
      if (confirms(observed)) return observed;
    } catch (_) {
      // An unavailable or invalid read proves nothing about this write.
    }
    // No blind retry. The next invocation can replay a committed v2 operation;
    // a v1 mutation without a request ID still uses its legacy revision check.
    throw new Error('No se pudo confirmar la escritura del registro de Sheets V4.');
  }
  return undefined;
}
