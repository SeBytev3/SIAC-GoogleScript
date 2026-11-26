const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const file = path.join(__dirname, '../profiles/gmail42/src/Siac42Hierarchy.gs');
const api = vm.runInNewContext(`${existsSync(file) ? readFileSync(file, 'utf8') : ''}
  ({
    author: typeof siac42HierarchyAuthor_ === 'function' ? siac42HierarchyAuthor_ : null,
    authorGrant: typeof siac42HierarchyAuthorGrant_ === 'function' ? siac42HierarchyAuthorGrant_ : null,
    assigned: typeof siac42HierarchyAssigned_ === 'function' ? siac42HierarchyAssigned_ : null,
    scope: typeof siac42HierarchyScope_ === 'function' ? siac42HierarchyScope_ : null,
    rename: typeof siac42CatalogRenameFactor9_ === 'function' ? siac42CatalogRenameFactor9_ : null,
  })`, { Map, Set });

const actor = 'journal-author@example.test';
const grant = (sectionId, extra = {}) => ({ role: 'author', programId: 'p', reportId: 'r', sectionId, ...extra });
const principal = (...grants) => ({ active: true, journalActorKey: actor, grants });
const sections = () => new Map([
  ['root', { id: 'root', parentId: null, assignees: [actor] }],
  ['middle', { id: 'middle', parentId: 'root', assignees: [] }],
  ['leaf', { id: 'leaf', parentId: 'middle', assignees: [] }],
  ['root-lookalike', { id: 'root-lookalike', parentId: null, assignees: [] }],
]);
const fixture = () => {
  const snapshot = { sections: sections() };
  const frozen = { editionId: 'f', state: 'Aprobado', snapshot };
  const live = { editionId: 'l', state: 'Devuelto' };
  const entry = { report: { id: 'r', programId: 'p' }, sections: sections(),
    workflow: { editionId: 'l', editions: new Map([['f', frozen], ['l', live]]) } };
  return { entry, live, frozen, snapshot };
};

test('inherits an author grant and assignment down exact parent links, not by section ID prefix', () => {
  assert.ok(api.author && api.authorGrant, 'expected hierarchy author APIs');
  const { entry } = fixture();
  const p = principal(grant('root'));
  assert.equal(api.author(entry, p, 'leaf'), true);
  assert.equal(api.authorGrant(entry, p, 'middle'), true);
  assert.equal(api.author(entry, p, 'root-lookalike'), false);
  assert.equal(api.authorGrant(entry, principal(grant('leaf')), 'root'), false);
});

test('author requires both effective inputs; grant and assignment may come from different nodes', () => {
  const { entry } = fixture();
  const p = principal(grant('middle'));
  assert.equal(api.author(entry, p, 'leaf'), true);
  assert.equal(api.author(entry, principal(), 'leaf'), false);
  entry.sections.get('root').assignees = [];
  assert.equal(api.author(entry, p, 'leaf'), false);
  assert.equal(api.authorGrant(entry, p, 'leaf'), true);
  entry.sections.set('root', { id: 'root', parentId: null, assignee: actor });
  assert.equal(api.author(entry, p, 'leaf'), true);
});

test('the domain can check effective assignments in replay without consulting current grants', () => {
  assert.ok(api.assigned, 'expected effective assignment API');
  const { entry } = fixture();
  assert.equal(api.assigned(entry, actor, 'leaf'), true);
  assert.equal(api.assigned(entry, 'other@example.test', 'leaf'), false);
  entry.sections.get('root').parentId = 'leaf';
  assert.equal(api.assigned(entry, actor, 'leaf'), false);
});

test('rejects inactive principals, mismatched program/report, and non-author grants', () => {
  const { entry } = fixture();
  for (const changes of [
    { programId: 'other' }, { reportId: 'other' }, { reportId: undefined },
    { sectionId: undefined }, { role: 'approver' }, { role: 'coordination' }, { role: 'reviewer' },
  ]) assert.equal(api.author(entry, principal(grant('root', changes)), 'leaf'), false);
  assert.equal(api.author(entry, { ...principal(grant('root')), active: false }, 'leaf'), false);
  assert.equal(api.author({ ...entry, report: { id: 'r' } }, principal(grant('root')), 'leaf'), false);
});

test('denies the entire target chain even if a direct match is found before a bad edge', () => {
  for (const change of [
    map => { map.get('root').parentId = 'leaf'; },
    map => { map.get('root').parentId = 'root'; },
    map => { map.get('root').parentId = 'missing'; },
    map => { delete map.get('middle').parentId; },
    map => { map.get('middle').id = 'not-middle'; },
    map => { map.get('middle').reportId = 'wrong-report'; },
  ]) {
    const { entry } = fixture();
    change(entry.sections);
    const p = principal(grant('root'), grant('leaf'));
    entry.sections.get('leaf').assignees = [actor];
    assert.equal(api.author(entry, p, 'leaf'), false);
    assert.equal(api.authorGrant(entry, p, 'leaf'), false);
    assert.equal(api.author(entry, p, 'absent'), false);
  }
});

test('views frozen author content only with a valid current and snapshot chain and assignment', () => {
  assert.ok(api.scope, 'expected hierarchy scope API');
  const p = principal(grant('root'));
  for (const mutate of [
    ({ entry }) => { entry.sections.get('root').assignees = []; },
    ({ snapshot }) => { snapshot.sections.get('root').assignees = []; },
    ({ entry }) => { entry.sections.get('leaf').parentId = null; },
    ({ snapshot }) => { snapshot.sections.get('leaf').parentId = null; },
    ({ snapshot }) => { snapshot.sections.get('root').parentId = 'missing'; },
  ]) {
    const model = fixture();
    const options = { frozen: true, requestedSectionId: 'leaf' };
    assert.equal(api.scope(model.entry, p, model.frozen, options).allowsAnnex('leaf', true), true);
    mutate(model);
    assert.equal(api.scope(model.entry, p, model.frozen, options), null);
  }
});

test('scope rejects foreign editions and mismatched request IDs; live author needs an editable current edition', () => {
  const { entry, live, frozen } = fixture();
  const p = principal(grant('root'));
  assert.equal(api.scope(entry, p, { ...frozen }, { frozen: true }), null);
  assert.equal(api.scope(entry, p, live, { programId: 'foreign' }), null);
  assert.equal(api.scope(entry, p, live, { reportId: 'foreign' }), null);
  assert.equal(api.scope(entry, { ...p, journalActorKey: undefined }, live), null);
  assert.equal(api.scope(entry, p, frozen), null);
  assert.ok(api.scope(entry, p, live));
  live.state = 'En revisión';
  assert.equal(api.scope(entry, p, live), null);
});

test('partial scope checks table origin AND anchor and annex binding without export elevation', () => {
  const { entry, frozen } = fixture();
  const p = principal(grant('root'));
  const view = api.scope(entry, p, frozen, { frozen: true });
  assert.deepEqual([...view.sectionIds], ['root', 'middle', 'leaf']);
  assert.equal(view.allowsTable('root', 'leaf'), true);
  assert.equal(view.allowsTable('root', 'root-lookalike'), false);
  assert.equal(view.allowsTable('root-lookalike', 'leaf'), false);
  assert.equal(view.allowsTable('leaf'), true);
  assert.equal(view.allowsTable('leaf', null), false);
  assert.equal(view.allowsAnnex('leaf', true), true);
  assert.equal(view.allowsAnnex('root-lookalike'), false);
  assert.equal(view.fullRole, null);
  assert.equal(view.canExport, false);
  const selected = api.scope(entry, p, frozen, { frozen: true, requestedSectionId: 'leaf' });
  assert.equal(selected.allowsTable('root', 'leaf'), false);
  assert.equal(selected.allowsAnnex('middle'), false);
});

test('a section reader is exact, not a binary reader or an integral exporter', () => {
  const { entry, frozen } = fixture();
  const view = api.scope(entry, principal(grant('middle', { role: 'reader' })), frozen, { frozen: true });
  assert.deepEqual([...view.sectionIds], ['middle']);
  assert.equal(view.allowsAnnex('middle'), true);
  assert.equal(view.allowsAnnex('middle', true), false);
  assert.equal(view.canExport, false);
});

test('a section reader must be bound to the report and valid in both sources', () => {
  const { entry, frozen } = fixture();
  const opts = { frozen: true };
  assert.equal(api.scope(entry, principal(grant('middle', { role: 'reader', reportId: undefined })), frozen, opts), null);
  const p = principal(grant('middle', { role: 'reader' }));
  entry.sections.get('middle').parentId = 'missing';
  assert.equal(api.scope(entry, p, frozen, opts), null);
});

test('integral export requires verified coordination and a complete frozen scope, never a single-section view', () => {
  const { entry, frozen } = fixture();
  const p = principal(grant(undefined, { role: 'coordination' }));
  const options = { frozen: true, fullRole: 'coordination' };
  assert.equal(api.scope(entry, p, frozen, options).canExport, true);
  assert.equal(api.scope(entry, { ...p, journalActorKey: undefined }, frozen, options), null);
  assert.equal(api.scope(entry, p, frozen, { ...options, requestedSectionId: 'leaf' }).canExport, false);
  assert.equal(api.scope(entry, principal(grant('root', { role: 'coordination' })), frozen, options), null);
  frozen.snapshot.sections.get('root').parentId = 'missing';
  assert.equal(api.scope(entry, p, frozen, options).canExport, false);
  assert.equal(api.scope(entry, p, frozen, options).allowsAnnex('leaf'), false);
});

test('new catalog renames only a verified F9 by macro and ID or an unambiguous factor label without mutation', () => {
  assert.ok(api.rename, 'expected new-catalog helper');
  const f9 = { id: 'p5035', title: 'Etiqueta original', kind: 'factor', parentId: null };
  const other = { ...f9, id: 'other', title: 'Factor 90. Otro' };
  const example = { ...f9, id: 'synthetic-9', title: '2.2.9 Factor 9. Ejemplo inventado' };
  const nonFactor = { ...f9, id: 'note', kind: 'section', title: 'Factor 9. Referencia de ejemplo' };
  const base = Object.freeze([
    Object.freeze({ id: 'alta-2025', nodes: Object.freeze([Object.freeze(f9), other]) }),
    { id: 'otra', nodes: [f9, nonFactor] },
    { id: 'piloto-ejemplo', nodes: [example, nonFactor] },
    { id: 'piloto-ambiguo', nodes: [example, { ...example, id: 'otro-9' }] },
    { id: 'piloto-no-es-f9', nodes: [{ ...example, title: 'Factor 9  .1 Ejemplo inventado' }] },
  ]);
  const replacement = 'Factor 9. Nombre aprobado de ejemplo';
  const projected = api.rename(base, replacement);
  assert.deepEqual(Array.from(projected, macro => Array.from(macro.nodes, n => n.title)), [
    [replacement, other.title], [f9.title, nonFactor.title], [replacement, nonFactor.title],
    [example.title, example.title],
    ['Factor 9  .1 Ejemplo inventado'],
  ]);
  assert.equal(projected[0].nodes[0].id, f9.id);
  assert.equal(projected[0].nodes[0].parentId, null);
  assert.equal(base[0].nodes[0].title, 'Etiqueta original');
  assert.equal(base[2].nodes[0].title, '2.2.9 Factor 9. Ejemplo inventado');
});

test('leaves the real synthetic pilot intact when there is no F9 or no approved new title', () => {
  const gmailCatalog = loadCatalog('profiles/gmail/src/Catalog.gs');
  const result = api.rename(gmailCatalog, 'Factor 9. Nuevo título de prueba');
  assert.deepEqual(JSON.stringify(result), JSON.stringify(gmailCatalog));
  const example = [{ id: 'piloto', nodes: [{ id: 'x', title: 'Factor 9. Antes', kind: 'factor' }] }];
  assert.deepEqual(api.rename(example), example);
});

function loadCatalog(relativePath) {
  return vm.runInNewContext(`${readFileSync(path.join(__dirname, '..', relativePath), 'utf8')}\nsiacCatalog_();`);
}
