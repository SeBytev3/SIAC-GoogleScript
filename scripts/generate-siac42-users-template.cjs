'use strict';

// Generador offline. Ejecuta el mismo generador de plantilla de Apps Script
// con un puerto local: usuarios, orden del libro y texto no provienen del disco.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { zipStore } = require('./export-local-zip.cjs');

function generateTemplate() {
  const actor = 'planeacion.sintetica@gmail.com';
  const scope = vm.createContext({
    Utilities: {
      newBlob: (text, _, name) => ({ name, bytes: Buffer.from(text, 'utf8') }),
      zip: parts => ({ getBytes: () => zipStore(parts.map(p => [p.name, p.bytes])) }),
      base64Encode: bytes => Buffer.from(bytes).toString('base64'),
    },
  }, { codeGeneration: { strings: false, wasm: false } });
  for (const file of ['profiles/gmail/src/GmailOidc.gs', 'profiles/gmail/src/GmailRegistry.gs',
    'profiles/gmail42/src/Siac42UsersExcel.gs']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), scope, { filename: file });
  }
  const unused = () => { throw new Error('La plantilla no debe leer ni escribir el padrón.'); };
  const template = scope.siac42UsersExcel_({
    ownerEmail: 'custodio.sintetico@gmail.com',
    now: unused,
    newPreviewId: unused,
    transaction: work => work({
      principal: () => ({ id: 'planeacion', email: actor, epoch: 1, active: true, grants: [{ role: 'admin' }] }),
      listUsers: unused, validateGrant: unused, getPreview: unused, savePreview: unused, commitPreview: unused,
    }),
  }).template();
  return { fileName: template.fileName, mimeType: template.mimeType, bytes: Buffer.from(template.base64, 'base64') };
}

if (require.main === module) {
  try {
    if (process.argv.length !== 3 || !/\.xlsx$/i.test(process.argv[2])) {
      throw new Error('Uso: node scripts/generate-siac42-users-template.cjs <archivo-nuevo.xlsx>');
    }
    const { bytes } = generateTemplate();
    fs.writeFileSync(process.argv[2], bytes, { flag: 'wx' });
    console.log(`Plantilla Excel sintetica generada (${bytes.length} bytes).`);
  } catch (error) {
    console.error(error.code === 'EEXIST' ? 'La salida ya existe; no se reemplazo.' : error.message);
    process.exitCode = 1;
  }
}

module.exports = { generateTemplate };
