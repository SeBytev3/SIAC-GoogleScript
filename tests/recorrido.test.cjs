const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const { createDemoServer } = require('../scripts/dev.cjs');

test('la aplicación local completa el recorrido con cada macroestructura documental', async t => {
  const server = createDemoServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const actor = 'responsable@example.test';
  const outsider = 'colaborador@example.test';
  async function request(action, payload, email) {
    const response = await fetch(`${origin}/api`, {
      method: 'POST',
      headers: {
        Origin: origin, 'Content-Type': 'application/json',
        ...(email ? { 'X-SIAC-Demo-Actor': email } : {}),
      },
      body: JSON.stringify({ action, payload }),
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  async function call(...args) {
    const result = await request(...args);
    assert.equal(result.ok, true, result.error?.message);
    return result.data;
  }
  const html = await (await fetch(`${origin}/`)).text();
  assert.match(html, /id="section-search"/);
  assert.doesNotMatch(html, /include_\(/);
  const { id: programId } = await call('createProgram', {
    code: 'DEMO-INTEGRACION', name: 'Programa ficticio de integración', campus: 'Campus ficticio',
  });
  for (const [version, count] of [['situacional-2025', 9], ['condiciones-2025', 137], ['alta-2025', 186]]) {
    const { id: reportId } = await call('createReport', {
      programId, macrostructureId: version, title: `Informe ficticio ${version}`, period: '2026-2', reportYear: 2026,
    });
    const report = await call('getReport', { reportId });
    assert.equal(report.sections.length, count);
    const selected = report.sections.find(section => section.kind === 'aspect') ?? report.sections[0];
    await call('assignSection', { reportId, sectionId: selected.id, assignee: actor, revision: 0 });
    const visible = await call('getReport', { reportId }, actor);
    assert.deepEqual(visible.sections.map(section => section.id), [selected.id]);
    assert.equal((await request('getReport', { reportId }, outsider)).ok, false);
    const content = `Diligenciamiento ficticio: ${version}`;
    await call('saveContent', { reportId, sectionId: selected.id, content, revision: 1 }, actor);
    const draft = await call('draft', { reportId });
    assert.match(draft.text, /^BORRADOR — NO APROBADO/);
    assert.ok(draft.text.includes(content));
    if (selected.guidance) assert.ok(!draft.text.includes(selected.guidance));
    assert.deepEqual(draft.sections.map(section => section.id), report.sections.map(section => section.id));
    assert.equal(draft.text.split('[Sin diligenciar]').length - 1, count - 1);
  }
});
