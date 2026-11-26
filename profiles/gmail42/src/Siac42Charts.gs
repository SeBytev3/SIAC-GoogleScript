const SIAC42_CHART_LIMITS_ = Object.freeze({ rows: 50, columns: 16, series: 6, slices: 12, cell: 160, magnitude: 1e12, png: 1024 * 1024 });
const SIAC42_CHART_KINDS_ = new Set(['bar', 'line', 'pie']);
const SIAC42_CHART_COLORS_ = ['#005D80', '#9D4A00', '#456C21', '#8B3B67', '#5357A7', '#147D72'];
const SIAC42_PNG_SIGNATURE_ = [137, 80, 78, 71, 13, 10, 26, 10];

function siac42ChartInvalid_() {
  siacInput_('la configuración o los datos del gráfico');
}

function siac42ChartFields_(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => keys.includes(key));
}

function siac42ChartId_(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(value)) siac42ChartInvalid_();
  return value;
}

function siac42ChartText_(value, max, optional = false) {
  if (optional && value === undefined) return '';
  if (typeof value !== 'string' || value.length > max || /[\p{Cc}\u2028\u2029]/u.test(value) ||
      (!optional && !value.trim())) siac42ChartInvalid_();
  return value.trim();
}

function siac42ChartOptions_(raw = {}) {
  if (!siac42ChartFields_(raw, ['title', 'width', 'height', 'legend', 'xTitle', 'yTitle'])) siac42ChartInvalid_();
  const { width = 640, height = 360, legend = true } = raw;
  if (!Number.isInteger(width) || width < 320 || width > 1000 ||
      !Number.isInteger(height) || height < 200 || height > 650 ||
      typeof legend !== 'boolean') siac42ChartInvalid_();
  return { title: siac42ChartText_(raw.title, 120, true), width, height, legend,
    xTitle: siac42ChartText_(raw.xTitle, 80, true), yTitle: siac42ChartText_(raw.yTitle, 80, true) };
}

function siac42ChartSource_(raw) {
  if (!siac42ChartFields_(raw, ['kind', 'tableId', 'headers', 'rows']) ||
      !['manual', 'table'].includes(raw.kind) ||
      !Array.isArray(raw.headers) || raw.headers.length < 2 || raw.headers.length > SIAC42_CHART_LIMITS_.columns ||
      !Array.isArray(raw.rows) || !raw.rows.length || raw.rows.length > SIAC42_CHART_LIMITS_.rows ||
      (raw.kind === 'manual' && raw.tableId !== undefined)) siac42ChartInvalid_();
  const headers = Array.from(raw.headers, value => {
    if (typeof value !== 'string') siac42ChartInvalid_();
    return siac42ChartText_(value, SIAC42_CHART_LIMITS_.cell, true);
  });
  const rows = Array.from(raw.rows, row => {
    if (!Array.isArray(row) || row.length !== headers.length) siac42ChartInvalid_();
    return Array.from(row, cell => {
      if (typeof cell === 'string') return siac42ChartText_(cell, SIAC42_CHART_LIMITS_.cell, true);
      if (cell === null || (typeof cell === 'number' && Number.isFinite(cell) && Math.abs(cell) <= SIAC42_CHART_LIMITS_.magnitude)) return cell;
      siac42ChartInvalid_();
    });
  });
  return { kind: raw.kind, ...(raw.kind === 'table' ? { tableId: siac42ChartId_(raw.tableId) } : {}), headers, rows };
}

function siac42ChartColumns_(columns, headers, kind) {
  const valid = index => Number.isInteger(index) && index >= 0 && index < headers.length;
  if (!siac42ChartFields_(columns, ['label', 'series']) || !valid(columns.label) ||
      !Array.isArray(columns.series) || !columns.series.length ||
      columns.series.length > (kind === 'pie' ? 1 : SIAC42_CHART_LIMITS_.series)) siac42ChartInvalid_();
  const used = new Set([columns.label]), labels = new Set();
  const series = Array.from(columns.series, item => {
    if (!siac42ChartFields_(item, ['column', 'label']) || !valid(item.column) || used.has(item.column)) siac42ChartInvalid_();
    const label = siac42ChartText_(item.label ?? headers[item.column], SIAC42_CHART_LIMITS_.cell);
    if (labels.has(label)) siac42ChartInvalid_();
    used.add(item.column);
    labels.add(label);
    return { column: item.column, label };
  });
  return { label: columns.label, series };
}

function siac42ChartValues_(kind, source, columns, options) {
  if ((kind === 'line' && source.rows.length < 2) ||
      (kind === 'pie' && (source.rows.length > SIAC42_CHART_LIMITS_.slices || options.xTitle || options.yTitle))) siac42ChartInvalid_();
  const labels = new Set();
  const rows = source.rows.map(row => {
    const cell = row[columns.label];
    if (cell === null || cell === '') siac42ChartInvalid_();
    const label = String(cell);
    if (labels.has(label)) siac42ChartInvalid_();
    labels.add(label);
    return [label, ...columns.series.map(({ column }) => {
      const raw = row[column];
      if (typeof raw !== 'number' && (typeof raw !== 'string' || !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw))) siac42ChartInvalid_();
      const value = Number(raw);
      if (!Number.isFinite(value) || Math.abs(value) > SIAC42_CHART_LIMITS_.magnitude || (kind === 'pie' && value < 0)) siac42ChartInvalid_();
      return value === 0 ? 0 : value;
    })];
  });
  if (kind === 'pie' && !rows.some(([, value]) => value > 0)) siac42ChartInvalid_();
  return { kind, headers: [source.headers[columns.label] || 'Etiqueta', ...columns.series.map(item => item.label)], rows, options };
}

// Persist the returned value in the same edition snapshot as the source table.
function siac42ChartSnapshot_(input) {
  if (!siac42ChartFields_(input, ['chartId', 'sectionId', 'version', 'kind', 'source', 'columns', 'options']) ||
      !Number.isSafeInteger(input.version) || input.version < 1 || !SIAC42_CHART_KINDS_.has(input.kind)) siac42ChartInvalid_();
  const chartId = siac42ChartId_(input.chartId), sectionId = siac42ChartId_(input.sectionId);
  const { version, kind } = input;
  const source = siac42ChartSource_(input.source);
  const columns = siac42ChartColumns_(input.columns, source.headers, kind);
  const options = siac42ChartOptions_(input.options);
  siac42ChartValues_(kind, source, columns, options);
  return { schemaVersion: 1, chartId, sectionId, version, kind, source, columns, options };
}

function siac42ChartPreview_(snapshot) {
  const { schemaVersion, ...value } = snapshot ?? {};
  if (schemaVersion !== 1) siac42ChartInvalid_();
  const { kind, source, columns, options } = siac42ChartSnapshot_(value);
  return siac42ChartValues_(kind, source, columns, options);
}

function siac42ChartPng_(snapshot, redact = text => text) {
  const { kind, headers, rows, options } = siac42ChartPreview_(snapshot);
  const data = Charts.newDataTable();
  data.addColumn(Charts.ColumnType.STRING, redact(headers[0]));
  headers.slice(1).forEach(label => data.addColumn(Charts.ColumnType.NUMBER, redact(label)));
  rows.forEach(([label, ...values]) => data.addRow([redact(label), ...values]));
  const builder = kind === 'bar' ? Charts.newBarChart() : kind === 'line' ? Charts.newLineChart() : Charts.newPieChart();
  builder.setDataTable(data.build()).setDimensions(options.width, options.height)
    .setTitle(redact(options.title)).setColors(SIAC42_CHART_COLORS_.slice())
    .setLegendPosition(options.legend ? Charts.Position.BOTTOM : Charts.Position.NONE);
  if (kind !== 'pie') builder.setXAxisTitle(redact(options.xTitle)).setYAxisTitle(redact(options.yTitle));
  const png = builder.build().getAs('image/png');
  const bytes = png.getBytes();
  if (png.getContentType() !== 'image/png' || bytes.length <= SIAC42_PNG_SIGNATURE_.length ||
      bytes.length > SIAC42_CHART_LIMITS_.png || !siacGoogleExportHasPrefix_(bytes, SIAC42_PNG_SIGNATURE_)) {
    siacWorkspaceExportUnavailable_();
  }
  return png;
}
