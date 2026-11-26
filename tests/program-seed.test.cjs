const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

test('la semilla reproduce en orden los 21 nombres de Planeación con IDs únicos y sin metadatos inventados', () => {
  const file = join(__dirname, '..', 'src', 'Programs.gs');
  assert.ok(existsSync(file), 'falta la semilla local de programas');
  const programs = JSON.parse(vm.runInNewContext(`${readFileSync(file, 'utf8')}\nJSON.stringify(siacProgramSeed_());`));
  assert.equal(programs.length, 21);
  assert.equal(new Set(programs.map(program => program.id)).size, 21);
  for (const program of programs) {
    assert.deepEqual(Object.keys(program).sort(), ['id', 'name']);
    const normalized = program.name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim().replace(/\s+/g, ' ');
    assert.equal(program.id, `prog-${createHash('sha256').update(normalized).digest('hex').slice(0, 24)}`);
  }
  // Digest of the ordered name vector read independently from Hoja1!A1:A21.
  const names = JSON.stringify(programs.map(program => program.name));
  assert.equal(createHash('sha256').update(names).digest('hex'), 'a3a047ce18710d8453fc4500ad300001b9f415eab05330662442edd8d0558c04');
});
