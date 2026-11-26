/**
 * Puerto síncrono, sólo servidor. transaction(fn) serializa con el mismo
 * bloqueo que las mutaciones del padrón y del catálogo de ámbitos. El tx debe
 * autenticar la sesión verificada al resolver principal(); nunca usar datos RPC.
 *
 * deps: {ownerEmail, now(): epochMs, newPreviewId(): id opaco, transaction(fn)}.
 * tx:
 * - principal(): {id,email,active,epoch,grants} vigente; null si no autenticado.
 * - listUsers(): [{id,email,name?,status,version,grants}]. Incluye reservados,
 *   suspendidos y revocados. version cubre metadatos y padrón; grants en un
 *   prerregistro son intención, nunca autorización efectiva.
 * - validateGrant(grant): true sólo si los padres/IDs exactos existen y son
 *   compatibles en el catálogo vigente. No se invoca para admin global.
 * - getPreview(id): registro privado íntegro o null.
 * - savePreview(record): inserción única; true sólo si guardado.
 * - commitPreview({previewId,actorId,changes,receipt}): true sólo confirmado;
 *   atómico y durable (incluido recibo único por previewId); si la escritura
 *   queda incierta debe bloquear y reconciliar, no reintentar a ciegas.
 *   Cambio importado: {id:null|id,email,name,grants}; reemplaza grants del
 *   destinatario existente o prepara un alta pendiente (sin admisión ni bind).
 *   Cambio de nombre: {id,email,name}, sin reescribir grants. El correo es una
 *   precondición, no un campo editable. Usar texto literal en la persistencia.
 *
 * El puerto aplica cuotas/estado del padrón, no activa ni vincula altas y
 * preserva auditoría. Gmail 4.1 no ofrece commitPreview por lotes. No delegar
 * esta operación a una secuencia de escrituras independientes.
 */
function siac42UsersExcel_(deps) {
  return SIAC42_USERS_EXCEL_.service(deps);
}

const SIAC42_USERS_EXCEL_ = (() => {
  const MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const FILE = 'plantilla-usuarios-siac.xlsx';
  const MAIN = 'xl/workbook.xml';
  const WORKBOOK_RELS = 'xl/_rels/workbook.xml.rels';
  const CONTENT_TYPES = '[Content_Types].xml';
  const SHARED = 'xl/sharedStrings.xml';
  const SHEET = /^xl\/worksheets\/sheet[1-9]\d{0,4}\.xml$/;
  const OXML = 'http://schemas.openxmlformats.org/';
  const STRICT = 'http://purl.oclc.org/ooxml/';
  const XML = `${OXML}spreadsheetml/2006/main`;
  const REL = `${OXML}officeDocument/2006/relationships`;
  const PKG = `${OXML}package/2006/relationships`;
  const TYPES = `${OXML}package/2006/content-types`;
  const SHEET_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml';
  const SHARED_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sharedstrings+xml';
  const HEADERS = ['Nombre', 'Correo', 'Roles', 'Programa (ID)', 'Informe (ID)', 'Sección (ID)'];
  const KEYS = ['name', 'email', 'roles', 'programId', 'reportId', 'sectionId'];
  const HEADER_KEYS = new Map([
    ['nombre', 'name'], ['correo', 'email'], ['email', 'email'], ['correo electronico', 'email'],
    ['roles', 'roles'], ['rol', 'roles'], ['programa (id)', 'programId'], ['programid', 'programId'],
    ['informe (id)', 'reportId'], ['reportid', 'reportId'],
    ['seccion (id)', 'sectionId'], ['sectionid', 'sectionId'],
  ]);
  const ROLES = new Map([
    ['admin', 'admin'], ['planeacion', 'admin'], ['coordination', 'coordination'],
    ['coordinacion', 'coordination'], ['author', 'author'], ['reviewer', 'reviewer'],
    ['approver', 'approver'], ['reader', 'reader'],
  ]);
  const MAX_BYTES = 1024 * 1024;
  const MAX_ROWS = 501; // Encabezado + hasta 500 filas físicas de datos.
  const MAX_PARTS = 128;
  const MAX_STRING = 512;
  const MAX_SHARED = 8000;
  const MAX_USERS = 500;
  const EXPIRES_MS = 15 * 60 * 1000;

  class ExcelError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }
  function fail(code, message) { throw new ExcelError(code, message); }
  function format(ok) {
    if (!ok) fail('USERS_XLSX_FORMAT', 'El archivo no es un Excel compatible con el padrón.');
  }
  function badHeaders() { fail('USERS_XLSX_HEADERS', 'Los encabezados no coinciden con la plantilla de usuarios.'); }
  function checkPort(ok) {
    if (!ok) fail('USERS_PORT', 'El almacenamiento del padrón no está disponible.');
  }
  const own = (x, key) => Object.prototype.hasOwnProperty.call(x, key);
  const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
  const fields = (x, keys) => record(x) && Object.keys(x).length === keys.length && keys.every(key => own(x, key));
  const clone = x => JSON.parse(JSON.stringify(x));
  const label = text => text.trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const noControls = s => !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(s);
  const internalId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
  const previewId = id => internalId(id) && id.length >= 24;
  const safeTime = value => Number.isSafeInteger(value) && value >= 0;
  const canonicalEmail = value => typeof value === 'string' && value.length <= MAX_STRING
    ? siacGmailCanonicalEmail_(value.trim()) : null;
  const mailbox = email => siacGmailMailboxKey_(email);
  const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const grantKey = grant => JSON.stringify(grant);
  const sortGrants = grants => grants.sort((a, b) => compare(grantKey(a), grantKey(b)));

  function nameValue(value) {
    if (typeof value !== 'string' || value.length > MAX_STRING || !noControls(value)) return null;
    const name = value.normalize('NFC').trim().replace(/\s+/gu, ' ');
    return name.length > 0 && name.length <= 150 && !/^[=+\-@]/.test(name) ? name : null;
  }

  function grantsValue(grants) {
    try { return sortGrants(siacGmailRegistryGrants_(grants)); }
    catch (_) { return null; }
  }

  function escapeXml(value) {
    return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]);
  }

  function templateFile() {
    const text = HEADERS.map((name, i) =>
      `<c r="${'ABCDEF'[i]}1" t="inlineStr"><is><t>${escapeXml(name)}</t></is></c>`).join('');
    const parts = [
      [CONTENT_TYPES, `<Types xmlns="${TYPES}">` +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        `<Override PartName="/${MAIN}" ContentType="${MIME}.main+xml"/>` +
        `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="${SHEET_TYPE}"/></Types>`],
      ['_rels/.rels', `<Relationships xmlns="${PKG}">` +
        `<Relationship Id="rId1" Type="${REL}/officeDocument" Target="${MAIN}"/></Relationships>`],
      [MAIN, `<workbook xmlns="${XML}" xmlns:r="${REL}"><sheets>` +
        '<sheet name="Usuarios" sheetId="1" r:id="rId1"/></sheets></workbook>'],
      [WORKBOOK_RELS, `<Relationships xmlns="${PKG}">` +
        `<Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`],
      ['xl/worksheets/sheet1.xml', `<worksheet xmlns="${XML}"><sheetData><row r="1">${text}</row></sheetData></worksheet>`],
    ];
    try {
      const blobs = parts.map(([name, body]) => Utilities.newBlob(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + body, 'application/xml', name));
      const bytes = Utilities.zip(blobs, FILE).getBytes();
      return { fileName: FILE, mimeType: MIME, base64: Utilities.base64Encode(bytes) };
    } catch (_) { checkPort(false); }
  }

  function readParts(input) {
    format(fields(input, ['bytes', 'fileName']) && typeof input.fileName === 'string' &&
      input.fileName.length <= 200 && /^[^/\\:\x00-\x1f\x7f\u2028\u2029]+\.xlsx$/i.test(input.fileName));
    format(Array.isArray(input.bytes) && input.bytes.length >= 22 && input.bytes.length <= MAX_BYTES);
    // El respaldo es la misma copia que se entrega a Utilities.unzip: el
    // validador verifica streams completos, tamaños reales, CRC, nombres,
    // relaciones y presupuestos ANTES de llamar al descompresor del runtime.
    const bytes = Array.from(input.bytes, byte => {
      format(Number.isInteger(byte) && byte >= -128 && byte <= 255);
      return byte << 24 >> 24;
    });
    try {
      const checked = siacWorkspaceValidateEvidence_(bytes, { fileName: input.fileName, mimeType: MIME, maxBytes: MAX_BYTES });
      format(checked.mimeType === MIME);
      const blobs = Utilities.unzip(Utilities.newBlob(bytes, 'application/zip', 'usuarios.zip'));
      format(Array.isArray(blobs) && blobs.length <= MAX_PARTS);
      const parts = new Map();
      for (const blob of blobs) {
        const path = blob.getName();
        if (![MAIN, WORKBOOK_RELS, CONTENT_TYPES, SHARED].includes(path) && !SHEET.test(path)) continue;
        format(!parts.has(path));
        const text = blob.getDataAsString('UTF-8').replace(/^\ufeff/, '');
        format(text.length > 0 && text.length <= MAX_BYTES);
        parts.set(path, text);
      }
      return parts;
    } catch (_) { format(false); }
  }

  const uri = element => element.getNamespace().getURI();
  const children = (el, ns, name) => el.getChildren().filter(child => uri(child) === ns && child.getName() === name);
  const attr = (el, key, ns) => el.getAttribute(key, ...(ns ? [XmlService.getNamespace(ns)] : []))?.getValue();
  function one(el, ns, name) {
    const result = children(el, ns, name);
    format(result.length === 1);
    return result[0];
  }
  function xmlRoot(parts, path, name, namespaces) {
    format(parts.has(path));
    try {
      const root = XmlService.parse(parts.get(path)).getRootElement();
      format(root.getName() === name && namespaces.includes(uri(root)));
      return root;
    } catch (_) { format(false); }
  }

  function workbookParts(parts) {
    const root = xmlRoot(parts, MAIN, 'workbook', [XML, `${STRICT}spreadsheetml/main`]);
    const ns = uri(root), relationship = ns === XML ? REL : `${STRICT}officeDocument/relationships`;
    const sheet = one(one(root, ns, 'sheets'), ns, 'sheet');
    const id = attr(sheet, 'id', relationship), state = attr(sheet, 'state');
    format(id && (state === undefined || state === 'visible'));

    const rels = xmlRoot(parts, WORKBOOK_RELS, 'Relationships', [PKG]);
    const declared = children(rels, PKG, 'Relationship');
    const relationshipPath = node => {
      format(node);
      const target = attr(node, 'Target');
      format(target && (attr(node, 'TargetMode') === undefined || attr(node, 'TargetMode') === 'Internal'));
      return target.startsWith('/') ? target.slice(1) : `xl/${target}`;
    };
    const worksheets = declared.filter(node => attr(node, 'Type') === `${relationship}/worksheet`);
    format(worksheets.length === 1 && attr(worksheets[0], 'Id') === id);
    const path = relationshipPath(worksheets[0]);
    format(SHEET.test(path));
    const strings = declared.filter(node => attr(node, 'Type') === `${relationship}/sharedStrings`);
    format(strings.length <= 1 && (!strings.length || relationshipPath(strings[0]) === SHARED));

    const types = xmlRoot(parts, CONTENT_TYPES, 'Types', [TYPES]);
    const overrides = new Map(children(types, TYPES, 'Override').map(node =>
      [attr(node, 'PartName').toLowerCase(), attr(node, 'ContentType').toLowerCase()]));
    format(overrides.get(`/${path.toLowerCase()}`) === SHEET_TYPE &&
      (!strings.length || overrides.get(`/${SHARED.toLowerCase()}`) === SHARED_TYPE));
    return { ns, path, shared: strings.length === 1 };
  }

  function stringItem(el, ns) {
    const plain = children(el, ns, 't'), runs = children(el, ns, 'r');
    format(plain.length <= 1 && !(plain.length && runs.length) && runs.length <= 128);
    const nodes = plain.length ? plain : runs.map(run => one(run, ns, 't'));
    const text = nodes.map(node => {
      format(node.getChildren().length === 0);
      return node.getText();
    }).join('');
    // ST_Xstring: un único pase conserva el literal con prefijo _x005F_.
    format(text.length <= 7 * MAX_STRING);
    const value = text.replace(/_x([0-9a-fA-F]{4})_/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    format(value.length <= MAX_STRING);
    return value;
  }

  function cellText(cell, ns, shared) {
    format(children(cell, ns, 'f').length === 0);
    const type = attr(cell, 't'), value = children(cell, ns, 'v'), inline = children(cell, ns, 'is');
    if (type === 'inlineStr') {
      format(!value.length && inline.length <= 1);
      return inline.length ? stringItem(inline[0], ns) : '';
    }
    if (type === 's') {
      format(!inline.length && value.length === 1 && !value[0].getChildren().length);
      const index = value[0].getText();
      format(/^(?:0|[1-9]\d{0,3})$/.test(index) && Number(index) < shared.length);
      return shared[Number(index)];
    }
    // La plantilla recibe texto: no convertir fechas, números, errores ni
    // resultados cacheados de fórmulas en datos del padrón.
    format(!inline.length && !value.length && (type === undefined || type === 'n'));
    return '';
  }

  function sheetRows(parts) {
    const { ns, path, shared } = workbookParts(parts);
    const sharedElements = shared ? children(xmlRoot(parts, SHARED, 'sst', [ns]), ns, 'si') : [];
    format(sharedElements.length <= MAX_SHARED);
    const texts = sharedElements.map(el => stringItem(el, ns));
    const ws = xmlRoot(parts, path, 'worksheet', [ns]);
    const grid = one(ws, ns, 'sheetData');
    const rows = children(grid, ns, 'row');
    format(rows.length <= MAX_ROWS && grid.getChildren().length === rows.length);
    let previous = 0;
    const result = rows.map(row => {
      const rowRef = attr(row, 'r');
      const number = Number(rowRef);
      format(/^[1-9]\d{0,2}$/.test(rowRef ?? '') && number > previous && number <= MAX_ROWS);
      previous = number;
      const seen = new Set(), values = new Map();
      const cells = children(row, ns, 'c');
      format(cells.length <= 64 && row.getChildren().length === cells.length);
      for (const cell of cells) {
        const ref = /^([A-Z]{1,3})([1-9]\d{0,2})$/.exec(attr(cell, 'r') ?? '');
        format(ref && Number(ref[2]) === number && !seen.has(ref[1]));
        seen.add(ref[1]);
        const text = cellText(cell, ns, texts);
        if (text.trim()) values.set(ref[1], text);
      }
      return { number, values };
    });
    const header = result.shift(), cols = new Map();
    if (!header || header.number !== 1) badHeaders();
    for (const [col, heading] of header.values) {
      const key = HEADER_KEYS.get(label(heading));
      if (!key || [...cols.values()].includes(key) || !/^[A-F]$/.test(col)) badHeaders();
      cols.set(col, key);
    }
    if (cols.size !== KEYS.length) badHeaders();
    return result.filter(row => row.values.size).map(({ number, values }) => {
      const raw = Object.fromEntries(KEYS.map(key => [key, '']));
      for (const [col, value] of values) {
        if (!cols.has(col)) badHeaders();
        raw[cols.get(col)] = value;
      }
      return { number, raw };
    });
  }

  function incoming({ number, raw }) {
    const issues = [];
    const name = nameValue(raw.name), email = canonicalEmail(raw.email);
    if (!name) issues.push('invalid-name');
    if (!email) issues.push('invalid-email');
    const roles = raw.roles.split(/[,;|\n]/).map(value => ROLES.get(label(value)));
    const scopeFields = KEYS.slice(3);
    const scope = Object.fromEntries(scopeFields.filter(key => raw[key].trim()).map(key => [key, raw[key].trim()]));
    let grants = [];
    if (!roles.length || roles.some(role => !role) || roles.length > ROLES.size) issues.push('invalid-roles');
    else if (new Set(roles).size !== roles.length) issues.push('duplicate-grant');
    else {
      grants = grantsValue(roles.map(role => ({ role, ...scope })));
      if (!grants || !Object.values(scope).every(value => noControls(value) && !/^[=+@]/.test(value))) {
        grants = [];
        issues.push('invalid-grants');
      }
    }
    return { rowNumbers: [number], name, email, grants, issues };
  }

  function groupRows(rows) {
    const byMailbox = new Map(), groups = [];
    for (const row of rows.map(incoming)) {
      const key = row.email && mailbox(row.email);
      const previous = key && byMailbox.get(key);
      if (!previous) {
        groups.push(row);
        if (key) byMailbox.set(key, row);
        continue;
      }
      previous.rowNumbers.push(...row.rowNumbers);
      previous.issues.push(...row.issues);
      if (previous.email !== row.email) previous.issues.push('mailbox-alias');
      if (previous.name !== row.name) previous.issues.push('conflicting-name');
      const keys = new Set(previous.grants.map(grantKey));
      for (const grant of row.grants) {
        if (keys.has(grantKey(grant))) previous.issues.push('duplicate-grant');
        else previous.grants.push(grant);
      }
      if (previous.grants.length > 24) previous.issues.push('invalid-grants');
      sortGrants(previous.grants);
    }
    return groups;
  }

  function directory(tx) {
    const records = tx.listUsers();
    checkPort(Array.isArray(records) && records.length <= MAX_USERS);
    const byMailbox = new Map(), byId = new Map();
    for (const entry of records) {
      checkPort(record(entry));
      const { id, status, version } = entry;
      const email = canonicalEmail(entry.email), grants = grantsValue(entry.grants);
      const name = entry.name == null || entry.name === '' ? '' : nameValue(entry.name);
      checkPort(internalId(id) && !byId.has(id) && email === entry.email && name !== null && grants &&
        ['pending', 'bound', 'suspended', 'revoked'].includes(status) &&
        (safeTime(version) || typeof version === 'string' && version.length > 0 && version.length <= 256));
      const user = { id, email, name, grants, status, version };
      const key = mailbox(email), matches = byMailbox.get(key) ?? [];
      matches.push(user);
      byMailbox.set(key, matches);
      byId.set(id, user);
    }
    return { byMailbox, byId };
  }

  function inspectRow(row, tx, index, actor, owner, kind) {
    const issues = [...row.issues];
    const key = row.email && mailbox(row.email);
    const matches = index.byMailbox.get(key) ?? [];
    const current = matches.length === 1 ? matches[0] : null;
    if (key === mailbox(actor.email) || current?.id === actor.id) issues.push('self-change');
    else if (key === owner) issues.push('owner-mailbox');
    else if (matches.length > 1) issues.push('ambiguous-existing');
    else if (current && current.email !== row.email) issues.push('existing-alias');
    else if (current && !['pending', 'bound'].includes(current.status)) issues.push('inactive-existing');
    if (!issues.length && kind === 'import' && row.grants.some(g => g.role !== 'admin' && tx.validateGrant({ ...g }) !== true)) {
      issues.push('invalid-scope');
    }
    const existing = current && current.email === row.email && !issues.some(issue =>
      ['self-change', 'owner-mailbox', 'existing-alias'].includes(issue)) ? current : null;
    return { issues: [...new Set(issues)], existing };
  }

  function service(deps) {
    const txMethods = ['principal', 'listUsers', 'validateGrant', 'getPreview', 'savePreview', 'commitPreview'];
    checkPort(record(deps) && ['transaction', 'newPreviewId', 'now'].every(key => typeof deps[key] === 'function') &&
      typeof siacGmailCanonicalEmail_ === 'function' && typeof siacGmailMailboxKey_ === 'function' &&
      typeof siacGmailRegistryGrants_ === 'function');
    const owner = mailbox(canonicalEmail(deps.ownerEmail));
    checkPort(owner);

    function withAdmin(run) {
      try {
        return deps.transaction(tx => {
          checkPort(tx && txMethods.every(key => typeof tx[key] === 'function'));
          const actor = tx.principal();
          const email = canonicalEmail(actor?.email);
          const grants = grantsValue(actor?.grants);
          if (actor?.active !== true || !internalId(actor.id) || !safeTime(actor.epoch) || !email ||
              mailbox(email) === owner || !grants?.some(grant => grant.role === 'admin')) {
            fail('USERS_ADMIN_REQUIRED', 'Sólo Planeación puede administrar el padrón.');
          }
          return run(tx, { id: actor.id, email, epoch: actor.epoch });
        });
      } catch (error) {
        if (error instanceof ExcelError) throw error;
        checkPort(false);
      }
    }

    function persist(tx, actor, index, kind, groups) {
      const rows = [], commands = [];
      for (const group of groups) {
        const { issues, existing } = inspectRow(group, tx, index, actor, owner, kind);
        const { rowNumbers, name, email, grants } = group;
        const status = issues.length ? 'conflict' : existing ? 'existing' : 'new';
        const pub = existing && { id: existing.id, email: existing.email, name: existing.name,
          grants: existing.grants, status: existing.status };
        rows.push({ rowNumbers, status, name, email, grants, existing: pub, issues });
        if (!issues.length) commands.push({ name, email, grants, expected: existing });
      }
      const id = deps.newPreviewId(), at = deps.now();
      checkPort(previewId(id) && safeTime(at) && safeTime(at + EXPIRES_MS));
      const canApply = commands.length === rows.length;
      const expiresAt = at + EXPIRES_MS;
      checkPort(tx.savePreview({ id, actor, kind, expiresAt, canApply, commands: canApply ? commands : [] }) === true);
      return clone({ previewId: id, expiresAt, canApply, rows });
    }

    function preview(input) {
      // Evita descomprimir para usuarios no autorizados y no retiene el lock
      // durante parsing. Vuelve a verificar la sesión antes de guardar la vista.
      withAdmin(() => true);
      const groups = groupRows(sheetRows(readParts(input)));
      if (!groups.length) fail('USERS_XLSX_EMPTY', 'El Excel no contiene usuarios.');
      return withAdmin((tx, actor) => persist(tx, actor, directory(tx), 'import', groups));
    }

    function previewEdit(input) {
      return withAdmin((tx, actor) => {
        const name = fields(input, ['id', 'name']) && nameValue(input.name);
        if (!name || !internalId(input.id)) fail('USERS_EDIT_INVALID', 'Los datos de edición no son válidos.');
        const index = directory(tx), current = index.byId.get(input.id);
        if (!current) fail('USERS_EDIT_NOT_FOUND', 'No se encontró el usuario.');
        return persist(tx, actor, index, 'edit', [{ rowNumbers: [], name, email: current.email,
          grants: current.grants, issues: [] }]);
      });
    }

    function apply(input) {
      return withAdmin((tx, actor) => {
        if (!fields(input, ['previewId', 'reviewed']) || !previewId(input.previewId) || input.reviewed !== true) {
          fail('USERS_REVIEW_REQUIRED', 'Confirme expresamente la vista previa.');
        }
        const id = input.previewId, saved = tx.getPreview(id);
        if (saved?.id !== id || saved.actor?.id !== actor.id || saved.actor?.epoch !== actor.epoch ||
            saved.actor?.email !== actor.email) fail('USERS_PREVIEW_NOT_FOUND', 'No se encontró la vista previa.');
        if (saved.receipt) return receiptDto(saved.receipt, id);
        if (saved.canApply !== true) fail('USERS_PREVIEW_BLOCKED', 'Resuelva los conflictos de la vista previa.');
        const now = deps.now();
        checkPort(safeTime(now) && safeTime(saved.expiresAt) && saved.expiresAt <= now + EXPIRES_MS &&
          ['edit', 'import'].includes(saved.kind) && Array.isArray(saved.commands) &&
          saved.commands.length >= 1 && saved.commands.length < MAX_ROWS &&
          (saved.kind !== 'edit' || saved.commands.length === 1));
        if (saved.expiresAt <= now) fail('USERS_PREVIEW_EXPIRED', 'La vista previa venció.');
        const { changes, receipt } = plan(tx, actor, directory(tx), owner, saved);
        if (!changes.length) return receiptDto(receipt, id);
        checkPort(tx.commitPreview({ previewId: id, actorId: actor.id, changes, receipt }) === true);
        return receiptDto(receipt, id);
      });
    }

    return Object.freeze({ template: () => withAdmin(templateFile), preview, previewEdit, apply });
  }

  function receiptDto(receipt, id) {
    const { previewId, created, updated, unchanged } = receipt;
    checkPort(previewId === id && [created, updated, unchanged].every(safeTime) &&
      created + updated + unchanged < MAX_ROWS);
    return { previewId, created, updated, unchanged };
  }

  function plan(tx, actor, index, owner, saved) {
    const receipt = { previewId: saved.id, created: 0, updated: 0, unchanged: 0 };
    const changes = [], seen = new Set(), isEdit = saved.kind === 'edit';
    for (const command of saved.commands) {
      const { name, email, grants, expected } = command;
      const key = mailbox(email), normalized = grantsValue(grants);
      checkPort(nameValue(name) === name && name !== null && canonicalEmail(email) === email &&
        key && !seen.has(key) && normalized && (isEdit ? record(expected) : normalized.length > 0));
      seen.add(key);
      const { issues, existing } = inspectRow({ email, grants: normalized, issues: [] }, tx, index, actor, owner, saved.kind);
      if (issues.length || !sameSnapshot(existing, expected)) {
        fail('USERS_PREVIEW_STALE', 'Cambió el padrón o el alcance. Genere otra vista previa.');
      }
      if (existing && existing.name === name && (isEdit || grantKey(existing.grants) === grantKey(normalized))) {
        receipt.unchanged++;
        continue;
      }
      changes.push({ id: existing?.id ?? null, email, name, ...(isEdit ? {} : { grants: normalized }) });
      if (existing) receipt.updated++;
      else receipt.created++;
    }
    return { changes, receipt };
  }

  function sameSnapshot(actual, expected) {
    if (!actual || !expected) return actual === expected;
    return ['id', 'email', 'name', 'status', 'version'].every(key => actual[key] === expected[key]) &&
      grantKey(actual.grants) === grantKey(expected.grants);
  }

  return Object.freeze({ service });
})();
