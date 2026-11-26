// Offline provisioner orchestrator for SIAC 4.2. Never runs clasp or network calls.
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { buildPackage } = require('./stage-siac42-gmail.cjs');
const { assertGasCompatibility } = require('../profiles/gmail42/integration/gas-syntax-guard.cjs');

const root = fs.realpathSync(path.join(__dirname, '..'));
const helperSource = path.join(root, 'profiles', 'gmail42', 'provision', 'GmailProvision.gs');
const setupHelperSource = path.join(root, 'profiles', 'gmail42', 'provision', 'GmailSetupEditor.gs');

const ROLE_DEFINITIONS = Object.freeze({
  SHEET: Object.freeze({
    logicalId: 'SHEET',
    propertyKey: 'SIAC_GMAIL_SPREADSHEET_ID',
    expectedMimeType: 'application/vnd.google-apps.spreadsheet',
  }),
  EVIDENCE: Object.freeze({
    logicalId: 'EVIDENCE',
    propertyKey: 'SIAC_GMAIL_EVIDENCE_FOLDER_ID',
    expectedMimeType: 'application/vnd.google-apps.folder',
  }),
  DOCS: Object.freeze({
    logicalId: 'DOCS',
    propertyKey: 'SIAC_GMAIL_DOCS_FOLDER_ID',
    expectedMimeType: 'application/vnd.google-apps.folder',
  }),
});

const FORBIDDEN_FILES = new Set(['.clasp.json', '.clasprc.json']);
const FORBIDDEN_NAME_RE = /(?:^|[._-])(?:clasp|clasprc|credentials?|secrets?|tokens?)(?:[._-]|$)/i;
const FORBIDDEN_CONTENT_RE = /(?:SIAC_GMAIL_SECRET|OAUTH_CLIENT_SECRET|ya29\.[A-Za-z0-9_-]+|1\/\/[A-Za-z0-9_-]+|"refresh_token"|"access_token"|"private_key")/;

class ProvisionCliError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function fail(code, message) {
  throw new ProvisionCliError(code, message);
}

function hashBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function canonicalGmailEmail(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || raw.length > 74 || !/^[a-z0-9]+(?:\.[a-z0-9]+)*@gmail\.com$/i.test(raw)) {
    fail('INVALID_INPUT', 'El correo custodio debe ser una dirección @gmail.com canónica.');
  }
  return raw.toLowerCase();
}

function isOutsideRepo(targetPath) {
  const relative = path.relative(root, targetPath);
  return Boolean(relative) && (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`));
}

function validateNewOutputPath(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.startsWith('-')) {
    fail('INVALID_PATH', 'Indique un directorio local nuevo fuera del proyecto.');
  }
  const requested = path.resolve(raw);
  const windows = process.platform === 'win32';
  if (windows && !/^[a-z]:\\[^:]*$/i.test(requested)) {
    fail('INVALID_PATH', 'La salida debe ser una ruta local.');
  }
  const leaf = path.basename(requested);
  if (!leaf || (windows && (/[. ]$/.test(leaf) || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:[ .]|$)/i.test(leaf)))) {
    fail('INVALID_PATH', 'Nombre de salida no válido.');
  }
  const parent = fs.realpathSync(path.dirname(requested));
  if (windows && !/^[a-z]:\\/i.test(parent)) {
    fail('INVALID_PATH', 'La salida debe ser una ruta local.');
  }
  const out = path.join(parent, leaf);
  if (!isOutsideRepo(out)) {
    fail('INVALID_PATH', 'La salida debe estar fuera del proyecto.');
  }
  return out;
}

function normalizeComparablePath(target) {
  return process.platform === 'win32'
    ? target.replace(/^[a-z]:/, drive => drive.toUpperCase())
    : target;
}

function validateExistingOutsideRepo(raw, expectType) {
  if (typeof raw !== 'string' || !raw.trim()) {
    fail('INVALID_PATH', 'Ruta inválida o vacía.');
  }
  const resolved = path.resolve(raw);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  if (expectType === 'file' && !stat.isFile()) {
    fail('INVALID_PATH', 'La ruta esperada no es un archivo regular.');
  }
  if (expectType === 'dir' && !stat.isDirectory()) {
    fail('INVALID_PATH', 'La ruta esperada no es un directorio.');
  }
  const real = fs.realpathSync(resolved);
  if (normalizeComparablePath(real) !== normalizeComparablePath(resolved) || !isOutsideRepo(real)) {
    fail('INVALID_PATH', 'La ruta debe estar fuera del proyecto y sin enlaces simbólicos.');
  }
  return real;
}

function loadHelperAsset(sourcePath, fileName) {
  let stat;
  try {
    stat = fs.lstatSync(sourcePath);
  } catch (err) {
    fail('MISSING_HELPER', `No se encontró el helper de aprovisionamiento (${err.code || 'ENOENT'}).`);
  }
  if (!stat.isFile() || fs.realpathSync(sourcePath) !== sourcePath) {
    fail('INVALID_HELPER', `El helper ${fileName} no es un archivo regular válido.`);
  }
  return { name: fileName, bytes: fs.readFileSync(sourcePath) };
}

function loadHelperFile() {
  return loadHelperAsset(helperSource, 'GmailProvision.gs');
}

function loadSetupHelperFile() {
  return loadHelperAsset(setupHelperSource, 'GmailSetupEditor.gs');
}

function patchAppsScriptAccess(files, access) {
  if (!['MYSELF', 'ANYONE'].includes(access)) {
    fail('INVALID_INPUT', 'Valor de --access no válido. Use MYSELF o ANYONE.');
  }
  return files.map(file => {
    if (file.name !== 'appsscript.json') return file;
    const raw = file.bytes.toString('utf8');
    const crlf = raw.includes('\r\n');
    const parsed = JSON.parse(raw);
    if (!parsed.webapp || parsed.webapp.executeAs !== 'USER_DEPLOYING') {
      fail('SECURITY_VIOLATION', 'El manifiesto debe conservar executeAs: USER_DEPLOYING.');
    }
    parsed.webapp.access = access;
    const text = `${JSON.stringify(parsed, null, 2)}\n`;
    return { ...file, bytes: Buffer.from(crlf ? text.replace(/\n/g, '\r\n') : text) };
  });
}

function assertOperationalClean(files) {
  if (files.length !== 41) {
    fail('SECURITY_VIOLATION', `El paquete operativo debe tener exactamente 41 archivos (obtenidos: ${files.length}).`);
  }
  for (const file of files) {
    if (file.name === 'GmailProvision.gs' || file.name === 'GmailSetupEditor.gs' || FORBIDDEN_FILES.has(file.name)) {
      fail('SECURITY_VIOLATION', `Archivo prohibido en paquete operativo: ${file.name}.`);
    }
    const text = file.bytes.toString('utf8');
    if (text.includes('siacGmailProvision') || text.includes('siacGmailSetup')) {
      fail('SECURITY_VIOLATION', `Referencia al helper detectada en ${file.name}.`);
    }
  }
}

function packageDigests(files) {
  const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name));
  const map = {};
  const parts = [];
  for (const file of sorted) {
    const digest = hashBytes(file.bytes);
    map[file.name] = digest;
    parts.push(`${file.name}:${digest}`);
  }
  return {
    files: map,
    bundleSha256: hashBytes(Buffer.from(parts.join('\n'), 'utf8')),
  };
}

function buildPackages({ access = 'MYSELF', factor9Title } = {}) {
  if (!['MYSELF', 'ANYONE'].includes(access)) {
    fail('INVALID_INPUT', 'Valor de --access no válido. Use MYSELF o ANYONE.');
  }
  const base41 = buildPackage({ factor9Title });
  assertOperationalClean(base41);

  const a4Files = patchAppsScriptAccess(base41, access);
  assertOperationalClean(a4Files);
  assertGasCompatibility(a4Files);

  const helper = loadHelperFile();
  // El paquete A3 con helper SIEMPRE fuerza webapp.access = MYSELF.
  const a3Files = [...patchAppsScriptAccess(base41, 'MYSELF'), helper];
  if (a3Files.length !== 42) {
    fail('SECURITY_VIOLATION', 'El paquete A3 debe contener exactamente 42 archivos.');
  }
  assertGasCompatibility(a3Files);

  const setupHelper = loadSetupHelperFile();
  // El paquete de editor E8/E10 con helper SIEMPRE fuerza webapp.access = MYSELF.
  const setupEditorFiles = [...patchAppsScriptAccess(base41, 'MYSELF'), setupHelper];
  if (setupEditorFiles.length !== 42) {
    fail('SECURITY_VIOLATION', 'El paquete de editor debe contener exactamente 42 archivos.');
  }
  assertGasCompatibility(setupEditorFiles);

  return {
    access,
    a3Files,
    setupEditorFiles,
    a4Files,
    a3Digests: packageDigests(a3Files),
    setupEditorDigests: packageDigests(setupEditorFiles),
    a4Digests: packageDigests(a4Files),
  };
}

function buildProvisionManifest({ packages, ownerEmail = null, now = new Date().toISOString() }) {
  const owner = canonicalGmailEmail(ownerEmail);
  const assets = {};
  for (const [roleName, def] of Object.entries(ROLE_DEFINITIONS)) {
    assets[roleName] = {
      logicalId: def.logicalId,
      propertyKey: def.propertyKey,
      expectedMimeType: def.expectedMimeType,
      remoteId: null,
      expectedOwner: owner,
      verificationStatus: 'pending',
      verifiedAt: null,
      aclResult: 'unverified',
      initializationStatus: 'not_initialized',
    };
  }
  return {
    schemaVersion: 1,
    createdAt: now,
    updatedAt: now,
    expectedOwner: owner,
    lastOperationResult: {
      mode: 'stage-temp',
      status: 'staged',
      at: now,
      access: packages.access,
    },
    packages: {
      a3ProvisionPayload: {
        fileCount: packages.a3Files.length,
        access: 'MYSELF',
        includesProvisionHelper: true,
        ...packages.a3Digests,
      },
      editorSetupPayload: {
        fileCount: packages.setupEditorFiles.length,
        access: 'MYSELF',
        includesSetupHelper: true,
        ...packages.setupEditorDigests,
      },
      a4OperationalPayload: {
        fileCount: packages.a4Files.length,
        access: packages.access,
        includesProvisionHelper: false,
        includesSetupHelper: false,
        ...packages.a4Digests,
      },
    },
    assets,
  };
}

function dryRun(options = {}) {
  const packages = buildPackages(options);
  return {
    dryRun: true,
    schemaVersion: 1,
    a3FileCount: packages.a3Files.length,
    a3Access: 'MYSELF',
    a3BundleSha256: packages.a3Digests.bundleSha256,
    setupEditorFileCount: packages.setupEditorFiles.length,
    setupEditorAccess: 'MYSELF',
    setupEditorBundleSha256: packages.setupEditorDigests.bundleSha256,
    a4FileCount: packages.a4Files.length,
    a4Access: packages.access,
    a4BundleSha256: packages.a4Digests.bundleSha256,
    provisionHelperExcludedFromA4: true,
    setupHelpersExcludedFromA4: true,
    written: false,
  };
}

function stageTemp(rawOutDir, options = {}) {
  const out = validateNewOutputPath(rawOutDir);
  const packages = buildPackages(options);
  const manifest = buildProvisionManifest({ packages, ownerEmail: options.ownerEmail ?? null });

  fs.mkdirSync(out, { mode: 0o700 });
  if (fs.realpathSync(out) !== out) fail('INVALID_PATH', 'La ruta de salida cambió.');

  const a3Dir = path.join(out, 'a3-provision-payload');
  const setupEditorDir = path.join(out, 'editor-setup-payload');
  const a4Dir = path.join(out, 'a4-operational-payload');
  fs.mkdirSync(a3Dir, { mode: 0o700 });
  fs.mkdirSync(setupEditorDir, { mode: 0o700 });
  fs.mkdirSync(a4Dir, { mode: 0o700 });

  for (const { name, bytes } of packages.a3Files) {
    fs.writeFileSync(path.join(a3Dir, name), bytes, { flag: 'wx', mode: 0o600 });
  }
  for (const { name, bytes } of packages.setupEditorFiles) {
    fs.writeFileSync(path.join(setupEditorDir, name), bytes, { flag: 'wx', mode: 0o600 });
  }
  for (const { name, bytes } of packages.a4Files) {
    fs.writeFileSync(path.join(a4Dir, name), bytes, { flag: 'wx', mode: 0o600 });
  }
  const manifestPath = path.join(out, 'provision-manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: 0o600 });

  return {
    dryRun: false,
    schemaVersion: 1,
    outDir: out,
    a3Dir,
    setupEditorDir,
    a4Dir,
    manifestPath,
    a3FileCount: packages.a3Files.length,
    setupEditorFileCount: packages.setupEditorFiles.length,
    setupEditorAccess: 'MYSELF',
    setupEditorBundleSha256: packages.setupEditorDigests.bundleSha256,
    setupHelpersExcludedFromA4: true,
    a4FileCount: packages.a4Files.length,
    a4Access: packages.access,
  };
}

function assertNoSecretsInText(raw, label) {
  if (FORBIDDEN_CONTENT_RE.test(raw)) {
    fail('SECURITY_VIOLATION', `Contenido sensible prohibido detectado en ${label}.`);
  }
}

function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    fail('MANIFEST_RECONCILE_REQUIRED', 'Manifiesto de aprovisionamiento corrupto: se requiere reconciliación explícita.');
  }
  if (manifest.schemaVersion !== 1 || !manifest.lastOperationResult || typeof manifest.lastOperationResult !== 'object') {
    fail('MANIFEST_RECONCILE_REQUIRED', 'Esquema de manifiesto inválido: se requiere reconciliación explícita.');
  }
  const a4Pkg = manifest.packages?.a4OperationalPayload;
  if (!a4Pkg || a4Pkg.fileCount !== 41 || a4Pkg.includesProvisionHelper !== false ||
      !a4Pkg.files || typeof a4Pkg.files !== 'object' || Object.keys(a4Pkg.files).length !== 41 ||
      typeof a4Pkg.bundleSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(a4Pkg.bundleSha256)) {
    fail('MANIFEST_RECONCILE_REQUIRED', 'Sección de paquete operativo inválida en manifiesto: se requiere reconciliación explícita.');
  }
  if ('GmailProvision.gs' in a4Pkg.files || 'GmailSetupEditor.gs' in a4Pkg.files) {
    fail('MANIFEST_RECONCILE_REQUIRED', 'Manifiesto operativo alterado: incluye helper de aprovisionamiento o editor.');
  }
  if (!manifest.assets || typeof manifest.assets !== 'object') {
    fail('MANIFEST_RECONCILE_REQUIRED', 'Faltan activos en el manifiesto: se requiere reconciliación explícita.');
  }
  const requiredFields = [
    'logicalId', 'expectedMimeType', 'remoteId', 'expectedOwner',
    'verificationStatus', 'verifiedAt', 'aclResult', 'initializationStatus',
  ];
  for (const [roleName, def] of Object.entries(ROLE_DEFINITIONS)) {
    const asset = manifest.assets[roleName];
    if (!asset || typeof asset !== 'object' || !requiredFields.every(f => Object.prototype.hasOwnProperty.call(asset, f)) ||
        asset.logicalId !== def.logicalId || asset.expectedMimeType !== def.expectedMimeType) {
      fail('MANIFEST_RECONCILE_REQUIRED', `Metadatos incompletos para ${roleName} en el manifiesto: se requiere reconciliación explícita.`);
    }
  }
  return manifest;
}

function hasExactKeys(obj, keys) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const actual = Object.keys(obj);
  return actual.length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(obj, k));
}

function validateReceipt(receipt) {
  if (!hasExactKeys(receipt, ['version', 'schemaVersion', 'status', 'operationId', 'ownerVerified', 'assets'])) {
    fail('VERIFY_FAILED', 'El recibo del editor es inválido o contiene campos no permitidos.');
  }
  if (receipt.version !== 1 || receipt.schemaVersion !== 1 ||
      !['provisioned', 'verified'].includes(receipt.status) ||
      receipt.ownerVerified !== true ||
      typeof receipt.operationId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(receipt.operationId) ||
      !hasExactKeys(receipt.assets, Object.keys(ROLE_DEFINITIONS))) {
    fail('VERIFY_FAILED', 'El recibo del editor no cumple el esquema esperado.');
  }
  for (const [roleName, def] of Object.entries(ROLE_DEFINITIONS)) {
    const item = receipt.assets[roleName];
    const allowedAssetKeys = roleName === 'SHEET'
      ? ['key', 'mimeType', 'status', 'action', 'acl', 'parentMatched', 'empty']
      : ['key', 'mimeType', 'status', 'action', 'acl', 'parentMatched'];
    if (!hasExactKeys(item, allowedAssetKeys) || item.key !== def.propertyKey || item.mimeType !== def.expectedMimeType ||
        item.status !== 'verified' || !['verify', 'verified'].includes(item.action) ||
        item.acl !== 'owner-only' || item.parentMatched !== true ||
        (roleName === 'SHEET' && item.empty !== true)) {
      fail('VERIFY_FAILED', `Verificación incompleta en el recibo para el rol ${roleName}.`);
    }
  }
  return receipt;
}

function verifyReceipt({ receiptPath, manifestPath, finalDir }) {
  if (!manifestPath) {
    fail('MANIFEST_RECONCILE_REQUIRED', 'Falta --manifest: ejecute reconciliación explícita.');
  }
  const validManifestPath = validateExistingOutsideRepo(manifestPath, 'file');
  if (!validManifestPath) {
    fail('MANIFEST_RECONCILE_REQUIRED', 'Manifiesto de aprovisionamiento perdido: ejecute reconciliación explícita.');
  }
  let manifestRaw;
  let manifest;
  try {
    manifestRaw = fs.readFileSync(validManifestPath, 'utf8');
    assertNoSecretsInText(manifestRaw, 'provision-manifest.json');
    manifest = JSON.parse(manifestRaw);
  } catch (err) {
    if (err instanceof ProvisionCliError) throw err;
    fail('MANIFEST_RECONCILE_REQUIRED', 'Manifiesto de aprovisionamiento corrupto: ejecute reconciliación explícita.');
  }
  validateManifest(manifest);

  const validReceiptPath = validateExistingOutsideRepo(receiptPath, 'file');
  if (!validReceiptPath) {
    fail('VERIFY_FAILED', 'No se encontró el archivo de recibo del editor.');
  }
  let receipt;
  try {
    const receiptRaw = fs.readFileSync(validReceiptPath, 'utf8');
    assertNoSecretsInText(receiptRaw, 'receipt.json');
    receipt = JSON.parse(receiptRaw);
  } catch (err) {
    if (err instanceof ProvisionCliError) throw err;
    fail('VERIFY_FAILED', 'El archivo de recibo está corrupto.');
  }
  validateReceipt(receipt);

  const validFinalDir = validateExistingOutsideRepo(finalDir, 'dir');
  if (!validFinalDir) {
    fail('VERIFY_FAILED', 'No se encontró el directorio operativo final de 41 archivos.');
  }
  const entries = fs.readdirSync(validFinalDir).sort();
  if (entries.includes('GmailProvision.gs') || entries.includes('GmailSetupEditor.gs')) {
    fail('VERIFY_FAILED', 'El directorio operativo final contiene un helper de editor prohibido.');
  }
  for (const name of entries) {
    if (FORBIDDEN_FILES.has(name) || FORBIDDEN_NAME_RE.test(name)) {
      fail('VERIFY_FAILED', `Archivo de credenciales o clasp prohibido en directorio final: ${name}.`);
    }
  }
  const expectedNames = Object.keys(manifest.packages.a4OperationalPayload.files).sort();
  if (entries.length !== 41 || JSON.stringify(entries) !== JSON.stringify(expectedNames)) {
    fail('VERIFY_FAILED', 'El inventario de 41 archivos finales no coincide con el manifiesto.');
  }

  const actualFiles = [];
  for (const name of entries) {
    const full = path.join(validFinalDir, name);
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || fs.realpathSync(full) !== full) {
      fail('VERIFY_FAILED', `Entrada no regular o enlace simbólico en directorio final: ${name}.`);
    }
    const bytes = fs.readFileSync(full);
    const text = bytes.toString('utf8');
    if (text.includes('siacGmailProvision') || text.includes('siacGmailSetup')) {
      fail('VERIFY_FAILED', `Referencia al helper detectada en archivo final: ${name}.`);
    }
    const digest = hashBytes(bytes);
    if (digest !== manifest.packages.a4OperationalPayload.files[name]) {
      fail('VERIFY_FAILED', `Hash SHA-256 divergente en archivo final: ${name}.`);
    }
    actualFiles.push({ name, bytes });
  }
  const actualDigests = packageDigests(actualFiles);
  if (actualDigests.bundleSha256 !== manifest.packages.a4OperationalPayload.bundleSha256) {
    fail('VERIFY_FAILED', 'El hash SHA-256 consolidado del paquete final no coincide con el manifiesto.');
  }

  return {
    ok: true,
    status: 'verified',
    schemaVersion: 1,
    operationId: receipt.operationId,
    fileCount: 41,
    bundleSha256: actualDigests.bundleSha256,
    provisionHelperExcluded: true,
    setupHelpersExcluded: true,
  };
}

function parseArgs(argv) {
  const args = argv.slice(2);
  let mode = 'dry-run';
  let stageOutDir = null;
  let access = 'MYSELF';
  let factor9Title;
  let ownerEmail = null;
  let receiptPath = null;
  let manifestPath = null;
  let finalDir = null;

  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const next = () => {
      if (i + 1 >= args.length || args[i + 1].startsWith('--')) {
        fail('INVALID_INPUT', `Falta valor para ${flag}.`);
      }
      return args[++i];
    };
    if (flag === '--dry-run') {
      mode = 'dry-run';
    } else if (flag === '--stage-temp') {
      mode = 'stage-temp';
      stageOutDir = next();
    } else if (flag === '--verify-receipt') {
      mode = 'verify-receipt';
      receiptPath = next();
    } else if (flag === '--manifest') {
      manifestPath = next();
    } else if (flag === '--final-dir') {
      finalDir = next();
    } else if (flag === '--access') {
      access = next();
    } else if (flag === '--factor9-title') {
      factor9Title = next();
    } else if (flag === '--owner-email') {
      ownerEmail = next();
    } else {
      fail('INVALID_INPUT', `Opción no reconocida: ${flag}.`);
    }
  }
  return { mode, stageOutDir, access, factor9Title, ownerEmail, receiptPath, manifestPath, finalDir };
}

if (require.main === module) {
  try {
    const opts = parseArgs(process.argv);
    let result;
    if (opts.mode === 'dry-run') {
      result = dryRun({ access: opts.access, factor9Title: opts.factor9Title });
    } else if (opts.mode === 'stage-temp') {
      result = stageTemp(opts.stageOutDir, {
        access: opts.access,
        factor9Title: opts.factor9Title,
        ownerEmail: opts.ownerEmail,
      });
    } else {
      result = verifyReceipt({
        receiptPath: opts.receiptPath,
        manifestPath: opts.manifestPath,
        finalDir: opts.finalDir,
      });
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    const code = error instanceof ProvisionCliError ? error.code : (error.code || 'PROVISION_CLI_ERROR');
    process.stderr.write(`${code}: ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  ProvisionCliError,
  buildPackage,
  buildPackages,
  buildProvisionManifest,
  dryRun,
  hashBytes,
  stageTemp,
  validateManifest,
  validateNewOutputPath,
  validateReceipt,
  verifyReceipt,
};
