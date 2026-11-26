const SIAC_GMAIL_REGISTRY_TAB_ = 'SIAC_GMAIL_REGISTRY';
const SIAC_GMAIL_REGISTRY_META_BASE_ = 2000000;
const SIAC_GMAIL_REGISTRY_META_KEY_ = 'sgreg';
const SIAC_GMAIL_REGISTRY_ANCHOR_ = 'SIAC_GMAIL_REGISTRY_ANCHOR';
const SIAC_GMAIL_WRITE_FENCE_ = 'SIAC_GMAIL_WRITE_FENCE';

// Permanent internal records, separate from disposable OAuth properties.
// mac(label, text) is already bound to the configured custody.
function siacGmailSealedProperty_(properties, mac, key) {
  function get() {
    const raw = properties.getProperty(key);
    if (raw === null) return null;
    if (typeof raw !== 'string' || raw.length > 2048) siacGmailDeny_();
    const container = JSON.parse(raw);
    if (!siacGmailFields_(container, ['text', 'tag']) || typeof container.text !== 'string' ||
        !siacGmailValue32_(container.tag) || !siacGmailEqual_(mac(key, container.text), container.tag)) siacGmailDeny_();
    return siacGmailJson_(container.text);
  }
  function set(value) {
    const text = JSON.stringify(value);
    const tag = mac(key, text);
    if (!siacGmailValue32_(tag)) siacGmailDeny_();
    properties.setProperty(key, JSON.stringify({ text, tag }));
  }
  return { get, set, remove: () => properties.deleteProperty(key) };
}

// The caller already owns ScriptLock. The marker must never expire or be
// reset just because an API reply or a read could not find the planned write.
function siacGmailWriteFence_(properties, mac) {
  const property = siacGmailSealedProperty_(properties, mac, SIAC_GMAIL_WRITE_FENCE_);
  function checked(entry) {
    if (!siacGmailFields_(entry, ['kind', 'ordinal', 'tag']) ||
        !['registry', 'journal', 'setup-legacy', 'setup-journal', 'setup-claims'].includes(entry.kind) ||
        !Number.isSafeInteger(entry.ordinal) || entry.ordinal < 0 || !siacGmailValue32_(entry.tag)) siacGmailDeny_();
    return { kind: entry.kind, ordinal: entry.ordinal, tag: entry.tag };
  }
  function pending() {
    const value = property.get();
    return value === null ? null : checked(value);
  }
  function begin(expected) {
    if (pending() !== null) siacGmailDeny_();
    property.set(checked(expected));
  }
  function confirm(expected) {
    const current = pending(), next = checked(expected);
    if (!current || current.kind !== next.kind || current.ordinal !== next.ordinal ||
        !siacGmailEqual_(current.tag, next.tag)) siacGmailDeny_();
    property.remove();
  }
  return Object.freeze({ pending, begin, confirm });
}

function siacGmailRegistrySheets_({ config, properties, mac, fence }) {
  const { spreadsheetId, journalId } = config;
  const title = SIAC_GMAIL_REGISTRY_TAB_, cap = SIAC_GMAIL_REGISTRY_CAP_, base = SIAC_GMAIL_REGISTRY_META_BASE_;
  const maxRowBytes = Math.max(...Object.values(SIAC_GMAIL_REGISTRY_LANES_).map(lane => lane.rowBytes));
  const metadataKey = SIAC_GMAIL_REGISTRY_META_KEY_;
  const anchor = siacGmailSealedProperty_(properties, mac, SIAC_GMAIL_REGISTRY_ANCHOR_);
  const sheetFields = 'properties(sheetId,title,sheetType,gridProperties(rowCount,columnCount))';
  const find = sheets => {
    if (!Array.isArray(sheets)) siacGmailDeny_();
    const matches = sheets.filter(sheet => sheet.properties?.title === title);
    if (matches.length > 1) siacGmailDeny_();
    return matches[0]?.properties;
  };
  const sign = (label, sheetId, fields) => mac(label, JSON.stringify([1, spreadsheetId, journalId, sheetId, fields]));
  const headTag = (sheetId, ordinal, rowTag) => sign('registry-head', sheetId, [ordinal, rowTag]);
  const genesis = sheetId => sign('registry-genesis', sheetId, []);
  const rowTag = (sheetId, ordinal, previous, text) => sign('registry-row', sheetId, [ordinal, previous, text]);
  const head = (sheetId, ordinal, row) => [String(ordinal), headTag(sheetId, ordinal, row)];
  const sig = (s, n) => ({ sheetId: s.sheetId, ordinal: n, tag: headTag(s.sheetId, n, s.tags[n]) });
  const same = (a, b) => a && a.sheetId === b.sheetId && a.ordinal === b.ordinal && siacGmailEqual_(a.tag, b.tag);

  function charge(usage, lane, text) {
    if (typeof lane !== 'string' || !siacGmailOwn_(SIAC_GMAIL_REGISTRY_LANES_, lane)) siacGmailDeny_();
    const limit = SIAC_GMAIL_REGISTRY_LANES_[lane];
    const current = usage[lane] ?? { rows: 0, bytes: 0 };
    const size = siacWorkspaceUtf8Bytes_(text);
    const next = { rows: current.rows + 1, bytes: current.bytes + size };
    if (size > limit.rowBytes || next.rows > limit.rows || next.bytes > limit.rowBytes * limit.rows) siacGmailDeny_();
    usage[lane] = next;
  }

  function markers(raw) {
    const found = new Set();
    if (!Array.isArray(raw)) siacGmailDeny_();
    for (const item of raw) {
      const ordinal = item.metadataId - base;
      const reserved = Number.isSafeInteger(ordinal) && ordinal >= 0 && ordinal <= cap;
      if (!reserved && item.metadataKey !== metadataKey) continue;
      if (!reserved || !Number.isSafeInteger(item.metadataId) || item.metadataKey !== metadataKey ||
          found.has(ordinal) || item.visibility !== 'DOCUMENT' ||
          !siacGmailFields_(item.location, ['spreadsheet']) || item.location.spreadsheet !== true ||
          ![undefined, ''].includes(item.metadataValue)) siacGmailDeny_();
      found.add(ordinal);
    }
    return found;
  }

  function discover() {
    return Sheets.Spreadsheets.get(spreadsheetId, {
      fields: `developerMetadata(metadataId,metadataKey,metadataValue,visibility,location),sheets(${sheetFields})`,
    });
  }

  function snapshot(discovery = discover()) {
    const candidate = find(discovery.sheets);
    if (!candidate) {
      if (markers(discovery.developerMetadata ?? []).size) siacGmailDeny_();
      return null;
    }
    const { sheetId } = candidate;
    if (!Number.isSafeInteger(sheetId) || sheetId < 0 || candidate.sheetType !== 'GRID' ||
        candidate.gridProperties?.rowCount !== cap + 1 || candidate.gridProperties.columnCount !== 2) siacGmailDeny_();
    // Head, rows and unique metadata fences from the same provider snapshot.
    const read = Sheets.Spreadsheets.get(spreadsheetId, {
      ranges: [`${title}!A1:B${cap + 1}`],
      fields: 'developerMetadata(metadataId,metadataKey,metadataValue,visibility,location),' +
        `sheets(${sheetFields},data(startRow,startColumn,rowData(values(userEnteredValue))))`,
    });
    if (read.sheets?.length !== 1 || find(read.sheets)?.sheetId !== sheetId) siacGmailDeny_();
    const [header, ...rows] = siacWorkspaceRows_(read.sheets, candidate);
    if (!header || header.length !== 2 || rows.length > cap || header[0] !== String(rows.length)) siacGmailDeny_();
    const fences = markers(read.developerMetadata ?? []);
    if (!fences.has(0) || fences.size !== rows.length + 1) siacGmailDeny_();
    const tags = [genesis(sheetId)], events = [], usage = Object.create(null);
    for (const [i, cells] of rows.entries()) {
      const ordinal = i + 1;
      const [text, tag] = cells;
      // UTF-16 length is only a cheap upper guard before hashing/parsing.
      // The same exact UTF-8 accounting applies at replay and append.
      if (cells.length !== 2 || !text || text.length > maxRowBytes ||
          !fences.has(ordinal) || !siacGmailEqual_(rowTag(sheetId, ordinal, tags[i], text), tag)) siacGmailDeny_();
      const event = siacGmailJson_(text);
      charge(usage, event.lane, text);
      tags.push(tag);
      events.push(event);
    }
    const result = { sheetId, tags, events, usage };
    if (!siacGmailEqual_(sig(result, events.length).tag, header[1])) siacGmailDeny_();
    return result;
  }

  function checked() {
    if (fence.pending() !== null) siacGmailDeny_();
    const current = snapshot();
    if (!current || !same(anchor.get(), sig(current, current.events.length))) siacGmailDeny_();
    return current;
  }

  function finish(expected, next) {
    anchor.set(next); // If clearing the fence fails, re-reading is idempotent.
    fence.confirm(expected);
  }

  function confirm(expected) {
    if (expected?.kind !== 'registry') return false;
    const current = snapshot();
    if (!current || expected.ordinal !== current.events.length) return false;
    const next = sig(current, expected.ordinal);
    if (!siacGmailEqual_(expected.tag, next.tag)) return false;
    const prior = anchor.get();
    if (!same(prior, next) &&
        !(expected.ordinal === 0 ? prior === null : same(prior, sig(current, expected.ordinal - 1)))) return false;
    const pending = fence.pending();
    if (!pending || pending.kind !== expected.kind || pending.ordinal !== expected.ordinal ||
        !siacGmailEqual_(pending.tag, expected.tag)) return false;
    finish(expected, next);
    return true;
  }

  const fenceRequest = ordinal => ({ createDeveloperMetadata: { developerMetadata: {
    metadataId: base + ordinal, metadataKey, visibility: 'DOCUMENT', location: { spreadsheet: true },
  } } });

  function write(next, requests) {
    const expected = { kind: 'registry', ordinal: next.ordinal, tag: next.tag };
    fence.begin(expected);
    let successful = false;
    try {
      const reply = Sheets.Spreadsheets.batchUpdate({ requests }, spreadsheetId);
      successful = reply?.replies?.length === requests.length;
    } catch (_) {
      // Unknown write outcome: reconcile only this exact head, never retry.
    }
    if (successful) finish(expected, next);
    else if (!confirm(expected)) siacGmailDeny_();
  }

  function initialize() {
    const pending = fence.pending();
    if (pending && !confirm(pending)) siacGmailDeny_();
    const discovery = discover();
    const current = snapshot(discovery);
    if (current) {
      if (!same(anchor.get(), sig(current, current.events.length))) siacGmailDeny_();
      return;
    }
    if (anchor.get() !== null) siacGmailDeny_();
    const used = new Set(discovery.sheets.map(sheet => sheet.properties.sheetId));
    let sheetId = 2030000000;
    while (used.has(sheetId)) sheetId--;
    const row = genesis(sheetId);
    write({ sheetId, ordinal: 0, tag: headTag(sheetId, 0, row) }, [
      fenceRequest(0),
      { addSheet: { properties: { title, sheetId, sheetType: 'GRID',
        gridProperties: { rowCount: cap + 1, columnCount: 2 } } } },
      siacWorkspaceCellsRequest_(sheetId, 0, head(sheetId, 0, row)),
    ]);
  }

  function append(ordinal, event) {
    const s = checked();
    const text = JSON.stringify(event);
    if (ordinal !== s.events.length + 1 || ordinal > cap) siacGmailDeny_();
    charge(s.usage, event?.lane, text);
    const { sheetId } = s;
    const tag = rowTag(sheetId, ordinal, s.tags[ordinal - 1], text);
    write({ sheetId, ordinal, tag: headTag(sheetId, ordinal, tag) }, [
      fenceRequest(ordinal),
      siacWorkspaceCellsRequest_(sheetId, ordinal, [text, tag]),
      siacWorkspaceCellsRequest_(sheetId, 0, head(sheetId, ordinal, tag)),
    ]);
  }

  return Object.freeze({ read: () => checked().events, status: () => {
    const { sheetId, events } = checked();
    return { sheetId, ordinal: events.length };
  }, append, initialize, confirm });
}
