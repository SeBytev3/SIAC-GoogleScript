const SIAC_SHEET_NAME_ = 'SIAC_EVENTS';
const SIAC_MAX_EVENT_CELLS_ = 8;
const SIAC_EVENT_CHARS_PER_PART_ = 20000;
const SIAC_SINGLE_CELL_CHARS_ = 45000;

function siacSheetsTransaction_(spreadsheetId, work, { forbidWorkspaceSeal = false, guardLegacyMode } = {}) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    siacFail_('BUSY', 'El piloto está ocupado. Intente de nuevo.');
  }
  try {
    guardLegacyMode?.();
    const book = SpreadsheetApp.openById(spreadsheetId);
    if (forbidWorkspaceSeal) siacSheetsRequireUnsealed_(book);
    const sheet = book.getSheetByName(SIAC_SHEET_NAME_);
    if (!sheet) siacBadConfig_();
    const count = sheet.getLastRow();
    const width = sheet.getLastColumn();
    if (count > SIAC_MAX_EVENTS_ || width > SIAC_MAX_EVENT_CELLS_) {
      throw new Error('Dimensiones inesperadas en el registro.');
    }
    const events = count ? sheet.getRange(1, 1, count, width).getValues().map(siacEventFromRow_) : [];
    let appendAttempted = false;
    return work(events, event => {
      if (appendAttempted) throw new Error('Solo se permite un evento por transacción.');
      const row = siacEventToRow_(event);
      guardLegacyMode?.();
      if (forbidWorkspaceSeal) siacSheetsRequireUnsealed_(book);
      // An append/flush error does not establish whether the row is durable.
      // Never retry in this transaction; the next one replays under the lock.
      appendAttempted = true;
      sheet.appendRow(row);
      SpreadsheetApp.flush();
    });
  } finally {
    lock.releaseLock();
  }
}

function siacSheetsRequireUnsealed_(book) {
  // These methods are available on a real Apps Script Spreadsheet. Old local
  // doubles only implement getSheetByName; keep them free of Workspace modules.
  const v4Tabs = typeof book.getSheets === 'function' && book.getSheets().some(sheet =>
    ['SIAC_EVENTS_V4', 'SIAC_V4_HEAD'].includes(sheet.getName()));
  const v4Marker = !v4Tabs && typeof book.getDeveloperMetadata === 'function' &&
    book.getDeveloperMetadata().some(marker => marker.getKey() === 'siac4');
  if (v4Tabs || v4Marker) siacFail_('SIAC_WORKSPACE_PAUSED', 'El piloto Workspace está pausado.');
}

function siacEventToRow_(event) {
  const encoded = JSON.stringify(event);
  if (encoded.length <= SIAC_SINGLE_CELL_CHARS_) return [encoded];
  const parts = Math.ceil(encoded.length / SIAC_EVENT_CHARS_PER_PART_);
  if (parts > SIAC_MAX_EVENT_CELLS_) {
    siacFail_('LIMIT_REACHED', 'El evento excede la capacidad por fila del piloto.');
  }
  // Everywhere, the value sent to Sheets begins with "{"; even partial cells
  // are JSON objects instead of raw text that could be interpreted as a formula.
  return Array.from({ length: parts }, (_, part) => JSON.stringify({
    part, parts,
    chunk: encoded.slice(part * SIAC_EVENT_CHARS_PER_PART_, (part + 1) * SIAC_EVENT_CHARS_PER_PART_)
  }));
}

function siacEventFromRow_(row) {
  let end = row.length;
  while (end > 0 && row[end - 1] === '') end--;
  if (end === 0) throw new Error('Fila de evento vacía.');
  const values = row.slice(0, end).map(cell => {
    if (typeof cell !== 'string' || cell[0] !== '{' || cell.length > SIAC_SINGLE_CELL_CHARS_) {
      throw new Error('Celda de evento inválida.');
    }
    return JSON.parse(cell);
  });
  if (values.length === 1 && !siacOwn_(values[0], 'chunk')) return values[0];
  if (values.length < 2 || values.some((value, index) => value.part !== index ||
      value.parts !== values.length || typeof value.chunk !== 'string' ||
      !value.chunk.length || value.chunk.length > SIAC_EVENT_CHARS_PER_PART_)) {
    throw new Error('Partes de evento incompletas.');
  }
  return JSON.parse(values.map(value => value.chunk).join(''));
}
