const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('exporta la plantilla real del padrón sin sobrescribir archivos', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'siac42-xlsx-'));
  const file = path.join(dir, 'usuarios.xlsx');
  const cli = path.join(__dirname, '../scripts/generate-siac42-users-template.cjs');
  try {
    const generate = () => spawnSync(process.execPath, [cli, file], { encoding: 'utf8' });
    const first = generate();
    assert.equal(first.status, 0, first.stderr);
    const workbook = fs.readFileSync(file);
    assert.deepEqual([...workbook.subarray(0, 4)], [0x50, 0x4b, 3, 4]);
    for (const value of ['[Content_Types].xml', 'xl/worksheets/sheet1.xml', 'Nombre', 'Roles', 'Programa (ID)']) {
      assert.ok(workbook.includes(Buffer.from(value)), value);
    }
    const second = generate();
    assert.notEqual(second.status, 0);
    assert.deepEqual(fs.readFileSync(file), workbook);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
