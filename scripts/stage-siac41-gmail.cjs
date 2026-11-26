// Offline only. No clasp configuration is generated or copied.
const fs = require('node:fs');
const path = require('node:path');

const root = fs.realpathSync(path.join(__dirname, '..'));
const common = [
  'Documents', 'Domain', 'DriveEvidence', 'GoogleExport', 'Journal', 'Sheets', 'Validation', 'Workflow',
  'Workspace', 'WorkspaceDrive', 'WorkspaceDriveClaims', 'WorkspaceEvidence', 'WorkspaceEvidenceValidation',
  'WorkspaceSheets',
].map(name => `${name}.gs`);
const gmail = [
  'Catalog', 'DocumentAssets', 'GmailAuth', 'GmailCode', 'GmailCustody', 'GmailOidc', 'GmailPolicy',
  'GmailProjection', 'GmailRegistry', 'GmailRegistrySheets', 'GmailRuntime', 'GmailWorkflow', 'Programs',
].map(name => `${name}.gs`).concat('appsscript.json', 'GmailIndex.html', 'GmailClient.html');

function packageFiles() {
  return [
    ...common.map(name => [name, path.join(root, 'src', name)]),
    ...gmail.map(name => [name, path.join(root, 'profiles', 'gmail', 'src', name)]),
  ].map(([name, source]) => {
    if (!fs.lstatSync(source).isFile() || fs.realpathSync(source) !== source) {
      throw new Error('La fuente no es un archivo regular de la ruta prevista.');
    }
    return { name, source };
  });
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
  // Resolve junctions and symlinks before the repository boundary check.
  const parent = fs.realpathSync(path.dirname(requested));
  if (windows && !/^[a-z]:\\/i.test(parent)) throw new Error('La salida debe ser una ruta local.');
  const out = path.join(parent, leaf);
  const relative = path.relative(root, out);
  if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))) {
    throw new Error('La salida debe estar fuera del proyecto.');
  }
  return out;
}

function stage(raw) {
  const out = outputPath(raw);
  // Buffer only the explicitly allowed files; a missing source leaves no output.
  const files = packageFiles().map(({ name, source }) => ({ name, bytes: fs.readFileSync(source) }));
  fs.mkdirSync(out, { mode: 0o700 }); // Exclusive; never use recursive here.
  if (fs.realpathSync(out) !== out) throw new Error('La ruta de salida cambió.');
  for (const { name, bytes } of files) {
    fs.writeFileSync(path.join(out, name), bytes, { flag: 'wx', mode: 0o600 });
  }
  return files.length;
}

if (require.main === module) {
  try {
    if (process.argv.length !== 3) throw new Error('Uso: node scripts/stage-siac41-gmail.cjs <directorio-nuevo-fuera-del-proyecto>');
    const count = stage(process.argv[2]);
    process.stdout.write(`Perfil sintético preparado localmente (${count} archivos). No se ha desplegado.\n`);
  } catch (error) {
    console.error(error.code ? `No se pudo preparar el paquete (${error.code}). Use un directorio nuevo con un padre existente.` : error.message);
    process.exitCode = 1;
  }
}

module.exports = { packageFiles };
