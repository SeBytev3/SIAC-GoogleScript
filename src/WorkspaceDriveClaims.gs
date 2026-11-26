// Claims are append-only reservations. Columns B/C are one-way markers for
// intent to create and observed integrity; neither is an atomic Drive snapshot.
const SIAC_WORKSPACE_DRIVE_CLAIMS_TAB_ = 'SIAC_DRIVE_CLAIMS';
const SIAC_WORKSPACE_DRIVE_CLAIM_CAP_ = 256; // 256 × 79 metadata characters < 30,000 per sheet.
const SIAC_WORKSPACE_DRIVE_SLOT_BASE_ = 1000000;
const SIAC_WORKSPACE_DRIVE_SLOT_KEY_ = 'siac.drive.slot';
const SIAC_WORKSPACE_DRIVE_CLAIMS_FIELDS_ =
  'properties(sheetId,title,sheetType,gridProperties(rowCount,columnCount)),' +
  'protectedRanges(range,warningOnly,unprotectedRanges,editors)';

function siacWorkspaceDriveClaims_(scope) {
  const tab = SIAC_WORKSPACE_DRIVE_CLAIMS_TAB_;
  const rowCount = SIAC_WORKSPACE_DRIVE_CLAIM_CAP_ + 1;
  const header = JSON.stringify({ version: 1, vault: scope.vault });
  const attemptedMarker = '{"uploadAttempted":true}';
  const verifiedMarker = '{"uploadVerified":true}';
  const unavailable = siacDriveEvidenceUnavailable_;

  function get(options) {
    const sheets = siacWorkspaceDriveCall_(() => Sheets.Spreadsheets.get(scope.spreadsheetId, options))?.sheets;
    if (!Array.isArray(sheets) || !sheets.length || sheets.some(sheet => !sheet?.properties)) unavailable();
    return sheets;
  }

  function write(requests) {
    // A failed/unknown response is not proof the requests were not applied.
    // The caller must reread the durable result; never blindly retry a batch.
    try {
      Sheets.Spreadsheets.batchUpdate({ requests }, scope.spreadsheetId);
    } catch (_) {
      // Also handles a competing request that won the unique metadata slot.
    }
  }

  function textCell(sheetId, rowIndex, columnIndex, stringValue) {
    return { updateCells: {
      start: { sheetId, rowIndex, columnIndex }, fields: 'userEnteredValue',
      rows: [{ values: [{ userEnteredValue: { stringValue } }] }],
    } };
  }

  function textAt(row, column) {
    const data = row?.values?.[column];
    if (!data || !Object.prototype.hasOwnProperty.call(data, 'userEnteredValue')) return null;
    if (typeof data.userEnteredValue?.stringValue !== 'string') unavailable();
    return data.userEnteredValue.stringValue;
  }

  function wholeSheetProtected(sheet) {
    if (!Array.isArray(sheet.protectedRanges)) return false;
    return sheet.protectedRanges.some(protection => {
      if (!protection?.range || Object.keys(protection.range).length !== 1 ||
          protection.range.sheetId !== sheet.properties.sheetId ||
          ![undefined, false].includes(protection.warningOnly) ||
          !(protection.unprotectedRanges === undefined ||
            Array.isArray(protection.unprotectedRanges) && !protection.unprotectedRanges.length)) return false;
      const editors = protection.editors ?? {};
      return [undefined, false].includes(editors.domainUsersCanEdit) &&
        (editors.groups === undefined || Array.isArray(editors.groups) && !editors.groups.length) &&
        (editors.users === undefined || Array.isArray(editors.users) &&
          editors.users.every(email => typeof email === 'string' && email.toLowerCase() === scope.ownerEmail));
    });
  }

  function decodeClaim(text) {
    let raw;
    try {
      raw = JSON.parse(text);
    } catch (_) {
      unavailable();
    }
    const manifest = siacDriveEvidenceManifest_(raw, 'EVIDENCE_UNAVAILABLE');
    const { commandFingerprint, driveId } = raw;
    if (!siacWorkspaceDriveHash_(commandFingerprint) || !siacWorkspaceDriveId_(driveId) ||
        driveId === scope.evidenceFolderId || JSON.stringify({ ...manifest, commandFingerprint, driveId }) !== text) {
      unavailable();
    }
    return { ...manifest, commandFingerprint, driveId };
  }

  function slotMetadata(sheetId, rowIndex, text) {
    return {
      metadataId: SIAC_WORKSPACE_DRIVE_SLOT_BASE_ + rowIndex - 1,
      metadataKey: SIAC_WORKSPACE_DRIVE_SLOT_KEY_,
      metadataValue: siacWorkspaceDriveDigest_(text),
      location: { dimensionRange: { sheetId, dimension: 'ROWS', startIndex: rowIndex, endIndex: rowIndex + 1 } },
      visibility: 'PROJECT',
    };
  }

  function matchesSlot(actual, expected) {
    const location = actual?.location?.dimensionRange;
    const range = expected.location.dimensionRange;
    return actual?.metadataId === expected.metadataId && actual.metadataKey === expected.metadataKey &&
      actual.metadataValue === expected.metadataValue && actual.visibility === expected.visibility &&
      location?.sheetId === range.sheetId && location.dimension === range.dimension &&
      location.startIndex === range.startIndex && location.endIndex === range.endIndex;
  }

  function snapshot() {
    const sheets = get({ ranges: [tab + '!A1:C' + rowCount],
      fields: 'sheets(' + SIAC_WORKSPACE_DRIVE_CLAIMS_FIELDS_ +
        ',data(startRow,startColumn,rowData(values(userEnteredValue)),rowMetadata(developerMetadata)))' });
    const sheet = sheets[0];
    const { title, sheetId, gridProperties, sheetType } = sheet.properties;
    const grid = sheet.data?.[0];
    if (sheets.length !== 1 || title !== tab || !Number.isInteger(sheetId) || sheetType !== 'GRID' ||
        gridProperties?.rowCount !== rowCount || gridProperties.columnCount !== 3 || !wholeSheetProtected(sheet) ||
        sheet.data?.length !== 1 || (grid?.startRow ?? 0) !== 0 || (grid?.startColumn ?? 0) !== 0) unavailable();
    const rows = grid.rowData;
    const rowMetadata = grid.rowMetadata ?? [];
    if (!Array.isArray(rows) || rows.length > rowCount || !Array.isArray(rowMetadata) ||
        rowMetadata.length > rowCount || textAt(rows[0], 0) !== header ||
        textAt(rows[0], 1) !== null || textAt(rows[0], 2) !== null ||
        rowMetadata[0]?.developerMetadata?.length) unavailable();

    const byStorage = new Map();
    const byDriveId = new Map();
    for (let i = 1; i < rowCount; i++) {
      const text = textAt(rows[i], 0);
      const attempted = textAt(rows[i], 1);
      const verified = textAt(rows[i], 2);
      const metadata = rowMetadata[i]?.developerMetadata ?? [];
      if (!Array.isArray(metadata)) unavailable();
      if (text === null) {
        if (metadata.length || attempted !== null || verified !== null) unavailable();
        continue;
      }
      // A gap, moved row, invalid protection/slot or duplicate fails closed.
      if (i !== byStorage.size + 1 || metadata.length !== 1 ||
          !matchesSlot(metadata[0], slotMetadata(sheetId, i, text)) ||
          (attempted !== null && attempted !== attemptedMarker) ||
          (verified !== null && (verified !== verifiedMarker || attempted === null))) unavailable();
      const claim = { ...decodeClaim(text), rowIndex: i, attempted: attempted !== null, verified: verified !== null };
      if (byStorage.has(claim.storageId) || byDriveId.has(claim.driveId)) unavailable();
      byStorage.set(claim.storageId, claim);
      byDriveId.set(claim.driveId, claim);
    }
    return { sheetId, byStorage, byDriveId };
  }

  function setup(beforeInitialBatch) {
    const sheets = get({ fields: 'sheets(properties(sheetId,title))' });
    if (sheets.some(sheet => sheet.properties.title === tab)) {
      snapshot();
      return;
    }
    const used = new Set(sheets.map(sheet => sheet.properties.sheetId));
    let sheetId = 2040000000;
    while (used.has(sheetId)) sheetId--;
    const requests = [
      { addSheet: { properties: { sheetId, title: tab, sheetType: 'GRID', gridProperties: {
        rowCount, columnCount: 3,
      } } } },
      textCell(sheetId, 0, 0, header),
      { addProtectedRange: { protectedRange: { range: { sheetId }, warningOnly: false,
        editors: { users: [scope.ownerEmail], domainUsersCanEdit: false } } } },
    ];
    // Keep local authorization failures outside the ambiguous provider-write handler.
    beforeInitialBatch?.();
    write(requests);
    snapshot();
  }

  function reserve(snapshotBefore, manifest, commandFingerprint, driveId) {
    const { byStorage, byDriveId, sheetId } = snapshotBefore;
    const previous = byStorage.get(manifest.storageId);
    if (previous) return previous;
    if (byStorage.size >= SIAC_WORKSPACE_DRIVE_CLAIM_CAP_) {
      siacFail_('LIMIT_REACHED', 'Se agotaron las reservas del piloto de evidencias.');
    }
    if (byDriveId.has(driveId)) unavailable();
    const rowIndex = byStorage.size + 1;
    const text = JSON.stringify({ ...manifest, commandFingerprint, driveId });
    // A delayed batch and a new writer can race for the same next row even
    // after the first Apps Script execution releases its lock. Both write
    // the same spreadsheet-unique metadata ID atomically with their cell.
    write([textCell(sheetId, rowIndex, 0, text),
      { createDeveloperMetadata: { developerMetadata: slotMetadata(sheetId, rowIndex, text) } }]);
    const durable = snapshot().byStorage.get(manifest.storageId);
    if (!durable) unavailable();
    return durable;
  }

  function mark(snapshotBefore, claim, field) {
    const live = snapshotBefore.byStorage.get(claim.storageId);
    if (!sameReservation(live, claim) || (field === 'verified' && !live.attempted)) unavailable();
    if (live[field]) return live;
    const attempted = field === 'attempted';
    write([textCell(snapshotBefore.sheetId, live.rowIndex, attempted ? 1 : 2,
      attempted ? attemptedMarker : verifiedMarker)]);
    const durable = snapshot().byStorage.get(live.storageId);
    if (!sameReservation(durable, live) || !durable[field]) unavailable();
    return durable;
  }

  function sameReservation(a, b) {
    return a && a.rowIndex === b.rowIndex && a.driveId === b.driveId &&
      a.commandFingerprint === b.commandFingerprint && siacWorkspaceDriveSameManifest_(a, b);
  }

  return { setup, snapshot, reserve, mark };
}
