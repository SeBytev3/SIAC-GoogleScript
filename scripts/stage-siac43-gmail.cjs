// Build an isolated SIAC 4.3 Apps Script package offline. No clasp config, no network.
const fs = require('node:fs');
const path = require('node:path');
const { buildPackage: buildPackage42 } = require('./stage-siac42-gmail.cjs');
const { transform43 } = require('../profiles/gmail43/integration/stage43.cjs');
const { assertGasCompatibility } = require('../profiles/gmail42/integration/gas-syntax-guard.cjs');

const root = fs.realpathSync(path.join(__dirname, '..'));
const siac43Modules = ['Siac43CatalogData', 'Siac43Model', 'Siac43Domain'];

function moduleFile(stem) {
  const name = `${stem}.gs`;
  const source = path.join(root, 'profiles', 'gmail43', 'src', name);
  const entry = fs.lstatSync(source);
  if (!entry.isFile() || fs.realpathSync(source) !== source) {
    throw new Error(`Fuente SIAC 4.3 inválida: ${name}.`);
  }
  return { name, bytes: fs.readFileSync(source) };
}

function institutionalFile(name) {
  const source = path.join(root, 'src', name);
  const entry = fs.lstatSync(source);
  if (!entry.isFile() || fs.realpathSync(source) !== source) {
    throw new Error(`Fuente institucional inválida: ${name}.`);
  }
  return { name, bytes: fs.readFileSync(source) };
}

function buildPackage(options = {}) {
  const base42 = buildPackage42(options);
  const factor9Title = (options.factor9Title || '2.2.9 Factor 9 — Bienestar Institucional').trim();
  const catalogSrc = institutionalFile('Catalog.gs').bytes.toString('utf8').replace(/\r\n/g, '\n');
  const wrappedCatalog = catalogSrc.replace(
    'function siacCatalog_() {',
    `function siacCatalog_() {\n  return siac42CatalogRenameFactor9_(siac42CatalogBase_(), ${JSON.stringify(factor9Title)});\n}\n\nfunction siac42CatalogBase_() {`
  );
  if (wrappedCatalog === catalogSrc) {
    throw new Error('SIAC 4.3: no se pudo envolver src/Catalog.gs.');
  }
  const assetsFile = institutionalFile('DocumentAssets.gs');
  const withInstitutionalCatalog = base42.map(file => {
    if (file.name === 'Catalog.gs') return { name: 'Catalog.gs', bytes: Buffer.from(wrappedCatalog) };
    if (file.name === 'DocumentAssets.gs') return assetsFile;
    return file;
  });
  const patched = transform43(withInstitutionalCatalog);
  const result = [
    ...patched.map(file => {
      if (file.name !== 'appsscript.json' || (options.withMail !== true && options.withAnonymous !== true)) return file;
      const manifest = JSON.parse(file.bytes.toString('utf8'));
      if (options.withMail === true) {
        const scope = 'https://www.googleapis.com/auth/script.send_mail';
        manifest.oauthScopes = [...new Set([...manifest.oauthScopes, scope])];
      }
      if (options.withAnonymous === true && manifest.webapp) {
        manifest.webapp.access = 'ANYONE_ANONYMOUS';
      }
      return { name: file.name, bytes: Buffer.from(JSON.stringify(manifest, null, 2) + '\n') };
    }),
    ...siac43Modules.map(moduleFile),
  ];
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
  const files = buildPackage(options);
  fs.mkdirSync(out, { mode: 0o700 });
  if (fs.realpathSync(out) !== out) throw new Error('La ruta de salida cambió.');
  for (const { name, bytes } of files) {
    fs.writeFileSync(path.join(out, name), bytes, { flag: 'wx', mode: 0o600 });
  }
  return files.length;
}

if (require.main === module) {
  try {
    const [out, ...flags] = process.argv.slice(2);
    const options = {};
    const usage = 'Uso: node scripts/stage-siac43-gmail.cjs <directorio-nuevo-fuera-del-proyecto> [--factor9-title <título-aprobado>] [--with-mail] [--with-anonymous]';
    if (!out) throw new Error(usage);
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === '--with-mail' && !options.withMail) options.withMail = true;
      else if (flags[i] === '--with-anonymous' && !options.withAnonymous) options.withAnonymous = true;
      else if (flags[i] === '--factor9-title' && options.factor9Title === undefined &&
          typeof flags[i + 1] === 'string' && !flags[i + 1].startsWith('--')) options.factor9Title = flags[++i];
      else throw new Error(usage);
    }
    const count = stage(out, options);
    process.stdout.write(`Perfil SIAC 4.3 preparado localmente (${count} archivos). No se ha desplegado.\n`);
  } catch (error) {
    console.error(error.code ? `No se pudo preparar el paquete (${error.code}). Use un directorio nuevo con un padre existente.` : error.message);
    process.exitCode = 1;
  }
}

module.exports = { buildPackage, stage };
