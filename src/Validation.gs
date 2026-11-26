const SIAC_ROLES_ = ['coordinator', 'contributor'];
const SIAC_COORDINATOR_ACTIONS_ = ['syncPrograms', 'createProgram', 'createReport', 'assignSection', 'draft', 'documentModel'];
const SIAC_WORKFLOW_COMMAND_FIELDS_ = ['reportId', 'editionId', 'expectedRevision', 'operationId'];
const SIAC_EVIDENCE_FIELDS_ = [...SIAC_WORKFLOW_COMMAND_FIELDS_, 'evidenceId', 'sectionIds', 'title', 'metadata'];
const SIAC_ACTION_FIELDS_ = new Map([
  ['list', []],
  ['syncPrograms', []],
  ['createProgram', ['code', 'name', 'campus']],
  ['createReport', ['programId', 'macrostructureId', 'title', 'period', 'reportYear', 'requestId']],
  ['getReport', ['reportId']],
  ['assignSection', [...SIAC_WORKFLOW_COMMAND_FIELDS_, 'sectionId', 'assignee', 'dueDate', 'revision']],
  ['saveContent', [...SIAC_WORKFLOW_COMMAND_FIELDS_, 'sectionId', 'content', 'revision']],
  ['saveMaterials', [...SIAC_WORKFLOW_COMMAND_FIELDS_, 'sectionId', 'revision', 'tables', 'references']],
  ['draft', ['reportId']],
  ['documentModel', ['reportId']],
  ['workflowGet', ['reportId']],
  ['workflowActivate', ['reportId', 'reviewerEmail', 'operationId']],
  ['workflowAssign', [...SIAC_WORKFLOW_COMMAND_FIELDS_, 'sectionId', 'assignees', 'dueDate']],
  ['workflowTransition', [...SIAC_WORKFLOW_COMMAND_FIELDS_, 'transition', 'observation']],
  ['workflowDocumentModel', ['reportId', 'editionId']],
  ['workflowReadEdition', ['reportId', 'editionId']],
  ['evidenceList', ['reportId', 'sectionId', 'editionId', 'query']],
  ['evidenceLink', [...SIAC_EVIDENCE_FIELDS_, 'url']],
  ['evidenceAttach', [...SIAC_WORKFLOW_COMMAND_FIELDS_, 'evidenceId', 'versionId', 'sectionIds']]
]);
const SIAC_MAX_SECTION_TABLES_ = 12;
const SIAC_MAX_TABLE_COLUMNS_ = 32;
const SIAC_MAX_TABLE_ROWS_ = 50;
const SIAC_MAX_REFERENCES_ = 30;
const SIAC_MAX_MATERIALS_CHARS_ = 16000;

class SiacError_ extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function siacFail_(code, message) {
  throw new SiacError_(code, message);
}

function siacEnvelope_(operation) {
  try {
    return { ok: true, data: operation() };
  } catch (error) {
    return error instanceof SiacError_
      ? { ok: false, error: { code: error.code, message: error.message } }
      : { ok: false, error: { code: 'INTERNAL', message: 'No se pudo completar la operación.' } };
  }
}

function siacOwn_(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function siacObject_(object) {
  return Object.prototype.toString.call(object) === '[object Object]';
}

function siacEmail_(raw) {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return email.length <= 254 && /^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email) ? email : null;
}

function siacRosterIncludes_(actors, email) {
  return typeof email === 'string' && siacEmail_(email) === email &&
    siacOwn_(actors, email) && SIAC_ROLES_.includes(actors[email]);
}

function siacActor_(actors, rawEmail) {
  const email = siacEmail_(rawEmail);
  if (!siacRosterIncludes_(actors, email)) {
    siacFail_('UNAUTHENTICATED', 'No hay una identidad autorizada para este piloto.');
  }
  return { email, role: actors[email] };
}

function siacRequireCoordinator_(actor) {
  if (actor.role !== 'coordinator') {
    siacFail_('FORBIDDEN', 'Esta operación requiere el rol de coordinación.');
  }
}

function siacInput_(field) {
  siacFail_('INVALID_INPUT', `Valor no válido para ${field}.`);
}

function siacNotFound_() {
  siacFail_('NOT_FOUND', 'No se encontró el recurso solicitado.');
}

function siacValidateRequest_(action, payload) {
  if (!SIAC_ACTION_FIELDS_.has(action)) siacFail_('INVALID_ACTION', 'Operación no reconocida.');
  if (!siacObject_(payload) || Object.keys(payload).some(key => !SIAC_ACTION_FIELDS_.get(action).includes(key))) {
    siacInput_('la solicitud');
  }
}

function siacLabel_(raw, field, max = 160, optional = false) {
  if (optional && raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.length > max || /[\x00-\x1f\x7f\u2028\u2029]/.test(raw) ||
      (!optional && !raw.trim())) {
    siacInput_(field);
  }
  return raw.trim();
}

function siacProgramNameKey_(name) {
  return name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim().replace(/\s+/g, ' ');
}

function siacFourDigitYear_(year) {
  return Number.isInteger(year) && year >= 1000 && year <= 9999;
}

function siacUuid_(raw) {
  return typeof raw === 'string' && raw.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw)
    ? raw.toLowerCase()
    : null;
}

function siacDate_(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw) || raw.startsWith('0000')) {
    siacInput_('el vencimiento');
  }
  const date = new Date(`${raw}T00:00:00.000Z`);
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== raw) {
    siacInput_('el vencimiento');
  }
  return raw;
}

function siacPlainText_(raw, max) {
  return typeof raw === 'string' && raw.length <= max && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(raw);
}

function siacContent_(raw) {
  if (!siacPlainText_(raw, 6000)) {
    siacInput_('el contenido');
  }
  return raw;
}

function siacHasOnlyFields_(value, fields) {
  return siacObject_(value) && Object.keys(value).every(key => fields.includes(key));
}

function siacMaterials_(tables, references, templates) {
  if (!Array.isArray(tables) || tables.length > SIAC_MAX_SECTION_TABLES_) siacInput_('las tablas');
  if (!Array.isArray(references) || references.length > SIAC_MAX_REFERENCES_) siacInput_('las referencias');
  const seen = new Set();
  const widths = new Map(templates.map(table => [table.id, table.headers.length]));
  const materials = {
    tables: Array.from(tables, table => siacMaterialTable_(table, widths, seen)),
    references: Array.from(references, siacMaterialReference_)
  };
  // Also bound the encoded total, including JSON escapes and a margin for the local transport.
  if (JSON.stringify(materials).length > SIAC_MAX_MATERIALS_CHARS_) siacInput_('el tamaño de los materiales');
  return materials;
}

function siacMaterialTable_(table, widths, seen) {
  if (!siacHasOnlyFields_(table, ['templateId', 'rows']) ||
      !widths.has(table.templateId) || seen.has(table.templateId) ||
      !Array.isArray(table.rows) || table.rows.length > SIAC_MAX_TABLE_ROWS_) {
    siacInput_('las tablas');
  }
  seen.add(table.templateId);
  const width = widths.get(table.templateId);
  const rows = Array.from(table.rows, row => {
    if (!Array.isArray(row) || row.length !== width) siacInput_('las filas de la tabla');
    return Array.from(row, cell => {
      if (!siacPlainText_(cell, 1000)) siacInput_('las celdas de la tabla');
      return cell;
    });
  });
  return { templateId: table.templateId, rows };
}

function siacMaterialReference_(reference) {
  if (!siacHasOnlyFields_(reference, ['title', 'url'])) siacInput_('las referencias');
  const title = siacLabel_(reference.title, 'el título de la referencia', 200);
  const url = siacLabel_(reference.url, 'el enlace de la referencia', 2048, true);
  if (url && !siacHttpsReference_(url)) siacInput_('el enlace de la referencia');
  return url ? { title, url } : { title };
}

function siacHttpsReference_(url) {
  // Apps Script has no WHATWG URL API. Accept absolute HTTPS links with an
  // ASCII DNS hostname (including punycode) or IPv4 and no userinfo.
  if (/[\s\p{C}\\<>"`]|%(?![0-9a-f]{2})/iu.test(url)) return false;
  const parts = /^https:\/\/([a-z0-9.-]+)(?::(\d{1,5}))?(?:[/?#]|$)/i.exec(url);
  if (!parts || (parts[2] !== undefined && Number(parts[2]) > 65535)) return false;
  const hostname = parts[1].replace(/\.$/, '');
  const labels = hostname.split('.');
  if (hostname.length > 253 ||
      !labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return false;
  // A numeric final component is parsed as an IP by browsers; require dotted decimal.
  if (/^(?:\d+|0x[0-9a-f]*)$/i.test(labels[labels.length - 1])) {
    return labels.length === 4 && labels.every(label => /^(?:0|[1-9]\d{0,2})$/.test(label) && Number(label) <= 255);
  }
  return true;
}

function siacCheckRevision_(raw, current) {
  if (!Number.isSafeInteger(raw) || raw < 0) siacInput_('la revisión');
  if (raw !== current) {
    siacFail_('CONFLICT', 'La sección cambió. Vuelva a cargar el informe antes de guardar.');
  }
}
