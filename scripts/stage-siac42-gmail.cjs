// Build an isolated Apps Script package offline. No clasp config, no network.
const fs = require('node:fs');
const path = require('node:path');
const { packageFiles } = require('./stage-siac41-gmail.cjs');
const { transform } = require('../profiles/gmail42/integration/staging.cjs');
const { transformExcel } = require('../profiles/gmail42/integration/excel.cjs');
const { integrateCharts } = require('../profiles/gmail42/integration/charts.cjs');
const { transformWord } = require('../profiles/gmail42/integration/word.cjs');
const { transformMediaExport } = require('../profiles/gmail42/integration/media-export.cjs');
const { transformPlanningClient } = require('../profiles/gmail42/integration/planning-client.cjs');
const { transformAuthoringClient } = require('../profiles/gmail42/integration/authoring-client.cjs');
const { assertGasCompatibility } = require('../profiles/gmail42/integration/gas-syntax-guard.cjs');

const root = fs.realpathSync(path.join(__dirname, '..'));
const features = [
  'Siac42UsersExcel', 'Siac42ExcelGateway',
  'Siac42Word', 'Siac42WordGateway',
  'Siac42Charts', 'Siac42DocumentMedia', 'Siac42ChartGateway',
];

function featureFile(stem, optional) {
  const name = `${stem}.gs`, source = path.join(root, 'profiles', 'gmail42', 'src', name);
  let entry;
  try { entry = fs.lstatSync(source); }
  catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
  if (!entry.isFile() || fs.realpathSync(source) !== source) {
    throw new Error(`Fuente de staging inválida: ${name}.`);
  }
  return { name, bytes: fs.readFileSync(source) };
}

function buildPackage({ factor9Title } = {}) {
  if (factor9Title !== undefined && (typeof factor9Title !== 'string' || !factor9Title.trim() ||
      factor9Title.length > 160 || /[\x00-\x1f\x7f\u2028\u2029]/.test(factor9Title))) {
    throw new Error('Título de Factor 9 inválido.');
  }
  const base = packageFiles().map(({ name, source }) => ({ name, bytes: fs.readFileSync(source) }));
  const core = transform(base, { factor9Title });
  const excelMap = transformExcel(new Map(core.map(({ name, bytes }) => [name, bytes.toString('utf8')])));
  const withExcel = core.map(file => {
    const raw = file.bytes.toString('utf8');
    const crlf = raw.includes('\r\n');
    const updated = excelMap.get(file.name);
    const normalized = updated?.replace(/\r\n/g, '\n');
    if (normalized === undefined || normalized === raw.replace(/\r\n/g, '\n')) return file;
    return { ...file, bytes: Buffer.from(crlf ? normalized.replace(/\n/g, '\r\n') : normalized) };
  });
  const withCharts = integrateCharts(withExcel);
  const withWord = transformWord([
    ...withCharts,
    featureFile('Siac42Bridge', false),
    featureFile('Siac42Hierarchy', false),
    featureFile('Siac42Deadlines', false),
    featureFile('Siac42Planning', false),
    ...features.map(stem => featureFile(stem, false)),
  ]);
  const result = transformMediaExport(withWord).map(file => {
    if (file.name !== 'GmailClient.html') return file;
    const raw = file.bytes.toString('utf8');
    const crlf = raw.includes('\r\n');
    const normalized = raw.replace(/\r\n/g, '\n');
    const updated = transformAuthoringClient(transformPlanningClient(normalized));
    return { ...file, bytes: Buffer.from(crlf ? updated.replace(/\n/g, '\r\n') : updated) };
  });
  assertGasCompatibility(result);
  return result;
}

function outputPath(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.startsWith('-')) {
    throw new Error('Indique un directorio local nuevo fuera del proyecto.');
  }
  const requested = path.resolve(raw);
  const windows = process.platform === 'win32';
  if (windows && !/^[a-z]:\\[^:]*$/i.test(requested)) throw new Error('La salida debe ser una ruta local.');
  const leaf = path.basename(requested);
  if (!leaf || (windows && (/[. ]$/.test(leaf) || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:[ .]|$)/i.test(leaf)))) {
    throw new Error('Nombre de salida no válido.');
  }
  const parent = fs.realpathSync(path.dirname(requested));
  if (windows && !/^[a-z]:\\/i.test(parent)) throw new Error('La salida debe ser una ruta local.');
  const out = path.join(parent, leaf);
  const relative = path.relative(root, out);
  if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))) {
    throw new Error('La salida debe estar fuera del proyecto.');
  }
  return out;
}

function stage(raw, options) {
  const out = outputPath(raw);
  const files = buildPackage(options); // Validate anchors and inputs before creating any output.
  fs.mkdirSync(out, { mode: 0o700 });
  if (fs.realpathSync(out) !== out) throw new Error('La ruta de salida cambió.');
  for (const { name, bytes } of files) {
    fs.writeFileSync(path.join(out, name), bytes, { flag: 'wx', mode: 0o600 });
  }
  return files.length;
}

if (require.main === module) {
  try {
    const [out, flag, factor9Title, ...extra] = process.argv.slice(2);
    if (!out || (flag !== undefined && (flag !== '--factor9-title' || factor9Title === undefined || extra.length))) {
      throw new Error('Uso: node scripts/stage-siac42-gmail.cjs <directorio-nuevo-fuera-del-proyecto> [--factor9-title <título-aprobado>]');
    }
    const count = stage(out, { factor9Title });
    process.stdout.write(`Perfil SIAC 4.2 preparado localmente (${count} archivos). No se ha desplegado.\n`);
  } catch (error) {
    console.error(error.code ? `No se pudo preparar el paquete (${error.code}). Use un directorio nuevo con un padre existente.` : error.message);
    process.exitCode = 1;
  }
}

module.exports = { buildPackage, stage };
