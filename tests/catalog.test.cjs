const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

function catalog() {
  const file = path.join(__dirname, '..', 'src', 'Catalog.gs');
  assert.ok(fs.existsSync(file), 'falta el catálogo ejecutable de las tres fuentes');
  return JSON.parse(vm.runInNewContext(`${fs.readFileSync(file, 'utf8')}\nJSON.stringify(siacCatalog_());`));
}

test('la selección ofrece solo las tres versiones documentales de 2025', () => {
  assert.deepEqual(catalog().map(({ id, year }) => [id, year]), [
    ['situacional-2025', 2025], ['condiciones-2025', 2025], ['alta-2025', 2025],
  ]);
});

test('el nombre visible y el año documental no implican una vigencia confirmada', () => {
  const options = catalog();
  assert.deepEqual(options.map(macro => macro.title), [
    'Informe situacional', 'Autoevaluación de condiciones de calidad', 'Autoevaluación de alta calidad',
  ]);
  for (const macro of options) {
    assert.equal(macro.year, 2025);
    assert.match(macro.source, /2025\.docx$/);
    assert.equal(macro.validity, null);
    assert.equal(macro.applicationStatus, 'unconfirmed');
  }
});

test('cada versión mantiene la jerarquía y el orden documental', () => {
  for (const { nodes } of catalog()) {
    const visited = new Set();
    for (const node of nodes) {
      assert.ok(node.parentId === null || visited.has(node.parentId), node.title);
      assert.ok(!visited.has(node.id), `clave duplicada: ${node.id}`);
      visited.add(node.id);
    }
  }
  const [situational, conditions, high] = catalog().map(({ nodes }) => nodes);
  assert.equal(situational.length, 9);
  assert.equal(situational[0].title, 'DATOS DEL PROGRAMA');
  assert.equal(situational.at(-1).title, 'CONCLUSIONES');
  assert.equal(conditions.filter(node => node.kind === 'condition').length, 9);
  assert.equal(conditions.filter(node => node.kind === 'criterion').length, 21);
  assert.equal(high.filter(node => node.kind === 'factor').length, 12);
  assert.equal(high.filter(node => node.kind === 'characteristic').length, 48);
  const research = high.find(node => /^2\.2\.8 Factor 8\./.test(node.title));
  assert.ok(high.some(node => /^Característica 34\./.test(node.title) && node.parentId === research.id));
});

test('los aspectos son hijos con guía, sin contenido ni resultados precargados', () => {
  const [, conditions, high] = catalog();
  for (const [macro, parentKind, expected] of [[conditions, 'criterion', 82], [high, 'characteristic', 100]]) {
    const aspects = macro.nodes.filter(node => node.kind === 'aspect');
    assert.equal(aspects.length, expected);
    for (const aspect of aspects) {
      assert.equal(macro.nodes.find(node => node.id === aspect.parentId)?.kind, parentKind);
      assert.match(aspect.title, /^Aspecto \d+$/);
      assert.ok(aspect.guidance.length > 20);
      assert.equal(Object.hasOwn(aspect, 'content'), false);
    }
  }
  assert.equal(high.normativeReference, 'Acuerdo 02 de 2020 (referencia de la plantilla)');
  assert.match(high.nodes.find(node => node.kind === 'aspect').guidance, /^Demostrar coherencia del Proyecto Educativo/);
});
