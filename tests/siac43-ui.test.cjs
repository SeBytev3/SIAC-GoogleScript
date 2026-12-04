'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Script } = require('node:vm');

const { assertGasCompatibility, scanGasCompatibility } = require('../profiles/gmail42/integration/gas-syntax-guard.cjs');

const ROOT = path.resolve(__dirname, '..');
const STAGE43_SCRIPT = path.join(ROOT, 'scripts', 'stage-siac43-gmail.cjs');
const DEV43_SCRIPT = path.join(ROOT, 'scripts', 'dev-siac43.cjs');
const INDEX43_FILE = path.join(ROOT, 'profiles', 'gmail43', 'src', 'Siac43Index.html');
const CLIENT43_FILE = path.join(ROOT, 'profiles', 'gmail43', 'src', 'Siac43Client.html');

const chromiumGate = {
  skip: process.env.SIAC4_CHROMIUM ? false : 'Requiere SIAC4_CHROMIUM ya instalado.',
};

const FORBIDDEN_UI_TEXT = [
  'SOLO PILOTO',
  'piloto Gmail',
  'Código privado de admisión',
  'Ticket mostrado',
  'ID de programa:',
  'ID de edición:',
  'ID de sección:',
  'ancla ',
];

async function withReviewFixture(run) {
  const { startServer } = require(DEV43_SCRIPT);
  const srv = await startServer({ port: 0, seedAutorIng: true });
  let browser;
  try {
    browser = await launchChromium();
    const { page } = browser;
    const js = body => page.eval(`${body}; return true;`);
    const click = selector => js(`document.querySelector(${JSON.stringify(selector)}).click()`);
    const wait = (expression, label) => waitFor(() => page.eval(expression), label, 5000);
    async function login(email) {
      await wait(`!document.getElementById('entry').hidden`, 'entrada de la fixture');
      await click('#google-signin-btn');
      await browser.waitPopupAndSelect(email);
      await wait(`document.body.dataset.siacReady === '1'`, 'Mi espacio para ' + email);
    }
    async function logout() {
      await click('#logout-btn');
      await wait(`!document.getElementById('entry').hidden`, 'cierre de sesión');
    }
    async function openSourceReport() {
      await click('#nav-reports');
      await js(`const p = document.getElementById('filter-program');
        p.value = [...p.options].find(o => o.textContent.includes('Ingeniería de Sistemas')).value;
        p.dispatchEvent(new Event('change', { bubbles:true }))`);
      await wait(`!document.getElementById('section-detail').hidden`, 'informe de origen abierto');
    }
    async function openAuthorTask() {
      await click('#my-tasks-list .btn-open-task');
      await wait(`!document.getElementById('section-detail').hidden && !document.getElementById('content').readOnly`, 'sección editable del autor');
    }
    async function sendSection() {
      await click('#btn-send-review');
      await wait(`document.getElementById('confirm-dialog').open`, 'confirmación de envío');
      await click('#confirm-dialog-accept');
    }
    async function saveFixtureText() {
      await js(`const field = document.getElementById('content'); field.value = 'Contenido suficiente para revisión de la fixture';
        field.dispatchEvent(new Event('input', { bubbles:true })); document.getElementById('content-form').requestSubmit()`);
      await wait(`document.getElementById('status').innerText.includes('Contenido guardado')`, 'borrador guardado');
    }
    async function configureNewReport(title) {
      await js(`document.getElementById('create-report-details').open = true;
        const form = document.getElementById('report-form');
        form.elements.programId.value = [...form.elements.programId.options].find(o => o.textContent.includes('Derecho')).value;
        form.elements.macrostructureId.value = 'alta-2025';
        form.elements.title.value = ${JSON.stringify(title)}`);
    }
    await page.send('Page.navigate', { url: srv.url });
    await wait(`Boolean(document.getElementById('google-signin-btn'))`, 'navegación local');
    await run({ srv, browser, page, js, click, wait, login, logout, openSourceReport, openAuthorTask, sendSection, saveFixtureText, configureNewReport });
  } finally {
    if (browser) await browser.close();
    await srv.close();
  }
}

test('Correcciones puntuales: Modelo muestra las tres macroestructuras', chromiumGate, async () => {
  await withReviewFixture(async ({ login, click, page }) => {
    await login('siac44fundadordemo@gmail.com');
    await click('#nav-admin');
    await click('#admin-subtab-model');
    assert.deepEqual(await page.eval(`[...document.getElementById('model-macro-select').options].map(o => o.value).sort()`),
      ['alta-2025', 'condiciones-2025', 'situacional-2025']);
  });
});

test('Correcciones puntuales: Matriz lista informes del programa incluso antes de activar su flujo', chromiumGate, async () => {
  await withReviewFixture(async ({ login, click, page, js, wait, configureNewReport }) => {
    await login('siac44fundadordemo@gmail.com');
    await click('#nav-reports');
    await configureNewReport('Informe sin activar para el selector');
    await js(`document.getElementById('report-form').requestSubmit()`);
    await wait(`document.getElementById('active-report').textContent.includes('Informe sin activar para el selector')`, 'informe creado');
    const reviewerForm = await page.eval(`({
      visible: document.getElementById('workflow-activate').getClientRects().length > 0,
      reviewers: document.getElementById('workflow-reviewer').options.length,
      disabled: document.getElementById('workflow-activate-submit').disabled
    })`);
    assert.equal(reviewerForm.visible, true);
    assert.ok(reviewerForm.reviewers > 0);
    assert.equal(reviewerForm.disabled, false);
    await click('#nav-matrix');
    const reports = program => page.eval(`
      const p = document.getElementById('matrix-assign-program');
      p.value = [...p.options].find(o => o.textContent === ${JSON.stringify(program)}).value;
      p.dispatchEvent(new Event('change', { bubbles:true }));
      return [...document.getElementById('matrix-assign-report').options].filter(o => o.value).map(o => o.textContent)
    `);
    assert.deepEqual(await reports('Derecho'), ['Informe sin activar para el selector']);
    assert.equal(await page.eval(`document.querySelector('#matrix-assign-form button[type="submit"]').disabled`), true);
    assert.ok((await reports('Ingeniería de Sistemas')).some(title => title.includes('Ingeniería de Sistemas')));
    assert.equal(await page.eval(`document.querySelector('#matrix-assign-form button[type="submit"]').disabled`), false);
  });
});

test('Correcciones puntuales: Matriz no muestra la discrepancia documental', chromiumGate, async () => {
  await withReviewFixture(async ({ login, click, page }) => {
    await login('siac44fundadordemo@gmail.com');
    await click('#nav-matrix');
    assert.doesNotMatch(await page.eval(`document.getElementById('tab-matrix').innerText`), /~71|se mencionaron/i);
  });
});

test('Ronda UX: Enviar a revisión protege el texto en vuelo y devuelve control tras fallo', chromiumGate, async () => {
  await withReviewFixture(async ({ srv, page, js, wait, login, openAuthorTask, sendSection, saveFixtureText }) => {
    await login('autor.ing@gmail.com');
    await openAuthorTask();
    await saveFixtureText();
    const initial = await page.eval(`document.getElementById('content').value`);
    srv.setFault({ action: 'siac43SectionDecision', delayMs: 550, code: 'UNREACHABLE' });
    await sendSection();
    await wait(`document.getElementById('btn-send-review').disabled`, 'envío en vuelo');
    assert.equal(await page.eval(`document.getElementById('content').readOnly`), true, 'congela solo la edición afectada');
    assert.equal(await page.eval(`document.getElementById('save-content').disabled`), true, 'no aparenta ofrecer guardado durante el envío');
    assert.equal(await page.eval(`document.getElementById('nav-workspace').disabled`), false, 'no bloquea la navegación');
    await wait(`!document.getElementById('error').hidden && !document.getElementById('btn-send-review').disabled`, 'fallo del envío');
    assert.equal(await page.eval(`document.getElementById('content').readOnly`), false, 'recupera control tras fallo');
    assert.equal(await page.eval(`document.getElementById('save-content').disabled`), false, 'restaura Guardar al fallar');
    assert.equal(await page.eval(`document.getElementById('content').value`), initial);
    assert.equal(await page.eval(`document.activeElement.id`), 'btn-send-review', 'devuelve foco al disparador');

    const updated = 'Texto nuevo enviado sin guardar antes';
    await js(`const txt = document.getElementById('content'); txt.value = ${JSON.stringify(updated)};
      txt.dispatchEvent(new Event('input', { bubbles:true }))`);
    srv.setFault({ action: 'siac43SectionDecision', delayMs: 550 });
    await sendSection();
    await wait(`document.getElementById('btn-send-review').disabled`, 'segundo envío en vuelo');
    assert.equal(await page.eval(`document.getElementById('content').readOnly && document.getElementById('content').value === ${JSON.stringify(updated)}`), true,
      'conserva el texto más reciente durante el envío');
    await wait(`document.getElementById('assignment-state').innerText.includes('En revisión') &&
      document.getElementById('status').innerText.includes('Sección enviada')`, 'envío confirmado');
    assert.equal(await page.eval(`document.getElementById('content').value`), updated);
    assert.equal(await page.eval(`document.getElementById('btn-send-review').hidden`), true);
    assert.ok(await page.eval(`['content', 'section-title'].includes(document.activeElement.id)`), 'el foco pasa a la sección ya enviada');
  });
});

test('Ronda UX: crear informe no borra un título posterior ni secuestra otro módulo', chromiumGate, async () => {
  await withReviewFixture(async ({ srv, page, click, js, wait, login, openSourceReport, configureNewReport }) => {
    await login('siac44fundadordemo@gmail.com');
    await openSourceReport();
    const source = await page.eval(`document.getElementById('active-report').textContent`);
    await configureNewReport('Informe fallido de la fixture');
    srv.setFault({ action: 'createReport', delayMs: 550, code: 'UNREACHABLE' });
    await js(`document.getElementById('report-form').requestSubmit()`);
    await wait(`document.getElementById('create-report').disabled`, 'alta en vuelo');
    await js(`const input = document.getElementById('report-title'); input.value = 'Título posterior al despacho';
      input.dispatchEvent(new Event('input', { bubbles:true }))`);
    await wait(`!document.getElementById('error').hidden && !document.getElementById('create-report').disabled`, 'fallo de alta');
    assert.equal(await page.eval(`document.getElementById('report-title').value`), 'Título posterior al despacho');
    assert.equal(await page.eval(`document.getElementById('active-report').textContent`), source);
    await configureNewReport('Informe nuevo sin secuestrar la vista');
    srv.setFault({ action: 'createReport', delayMs: 550 });
    await js(`document.getElementById('report-form').requestSubmit()`);
    await wait(`document.getElementById('create-report').disabled`, 'alta válida en vuelo');
    await js(`const input = document.getElementById('report-title'); input.value = 'Siguiente borrador';
      input.dispatchEvent(new Event('input', { bubbles:true }))`);
    await click('#nav-matrix');
    await wait(`document.getElementById('status').innerText.includes('Informe creado') && !document.getElementById('create-report').disabled`, 'acuse sin navegación forzada');
    assert.equal(await page.eval(`document.getElementById('tab-matrix').hidden`), false);
    assert.equal(await page.eval(`document.getElementById('report-title').value`), 'Siguiente borrador');
    assert.equal(await page.eval(`document.getElementById('active-report').textContent`), source);
    await click('#nav-reports');
    await js(`const p = document.getElementById('filter-program'); p.value = '';
      p.dispatchEvent(new Event('change', { bubbles:true }))`);
    assert.match(await page.eval(`document.getElementById('open-report').textContent`), /Informe nuevo sin secuestrar la vista/);
    await configureNewReport('Informe creado con formulario en uso');
    srv.setFault({ action: 'createReport', delayMs: 550 });
    await js(`document.getElementById('report-form').requestSubmit()`);
    await wait(`document.getElementById('create-report').disabled`, 'segunda alta válida en vuelo');
    await js(`const input = document.getElementById('report-title'); input.value = 'No borrar aun en el mismo módulo';
      input.dispatchEvent(new Event('input', { bubbles:true }))`);
    await wait(`document.getElementById('status').innerText.includes('Informe creado') && !document.getElementById('create-report').disabled`, 'segunda alta confirmada');
    assert.equal(await page.eval(`document.getElementById('active-report').textContent`), source);
    assert.equal(await page.eval(`document.getElementById('report-title').value`), 'No borrar aun en el mismo módulo');
    await configureNewReport('Informe abierto sin intervención posterior');
    await js(`document.getElementById('report-form').requestSubmit()`);
    await wait(`document.getElementById('active-report').innerText.includes('Informe abierto sin intervención posterior') &&
      document.getElementById('status').innerText.includes('Informe creado')`, 'se conserva la apertura contextual si no hubo cambios');
  });
});

for (const action of ['workflowGet', 'getReport', 'evidenceList']) {
  test(`Ronda UX: refresh muestra el fallo parcial de ${action}`, chromiumGate, async () => {
    await withReviewFixture(async ({ srv, page, click, wait, login, openAuthorTask }) => {
      await login('autor.ing@gmail.com');
      await openAuthorTask();
      srv.setFault({ action, code: 'UNREACHABLE' });
      await click('#refresh-reports-btn');
      await wait(`!document.getElementById('refresh-reports-btn').disabled`, 'final de actualización');
      assert.match(await page.eval(`document.getElementById('error').innerText`), /informe.*(conexión|actualizar)/i);
      assert.doesNotMatch(await page.eval(`document.getElementById('status').innerText`), /Informes actualizados/);
      assert.equal(await page.eval(`document.getElementById('error-actions').hidden`), false, 'ofrece reintentar solo la lectura');
      await click('#error-retry-btn');
      await wait(`document.getElementById('error').hidden && document.getElementById('status').innerText.includes('actualizad')`, 'lectura recuperada');
    });
  });
}

test('Ronda UX: conserva el acuse de escritura cuando falla la lectura posterior', chromiumGate, async () => {
  await withReviewFixture(async ({ srv, page, js, click, wait, login, openAuthorTask }) => {
    await login('autor.ing@gmail.com');
    await openAuthorTask();
    srv.resetRpcLog();
    srv.setFault({ action: 'getReport', code: 'UNREACHABLE' });
    await js(`const field = document.getElementById('content'); field.value = 'Guardado confirmado localmente';
      field.dispatchEvent(new Event('input', { bubbles:true })); document.getElementById('content-form').requestSubmit()`);
    await wait(`document.getElementById('status').innerText.includes('Contenido guardado')`, 'acuse de escritura');
    assert.match(await page.eval(`document.getElementById('error').innerText`), /informe.*(conexión|actualizar)/i);
    assert.equal(await page.eval(`document.getElementById('content').value`), 'Guardado confirmado localmente');
    await click('#error-retry-btn');
    await wait(`document.getElementById('error').hidden && document.getElementById('status').innerText.includes('actualizad')`, 'lectura recuperada');
    assert.equal(srv.getRpcLog().filter(call => call.action === 'saveContent').length, 1);
  });
});

test('Ronda UX: conserva observaciones independientes de editor y cola tras refresh', chromiumGate, async () => {
  await withReviewFixture(async ({ srv, page, click, js, wait, login, logout, openAuthorTask, openSourceReport, sendSection, saveFixtureText }) => {
    await login('autor.ing@gmail.com');
    await openAuthorTask();
    await saveFixtureText();
    await sendSection();
    await wait(`document.getElementById('assignment-state').innerText.includes('En revisión')`, 'sección enviada');
    await logout();
    await login('planeacion.ucc@gmail.com');
    await wait(`Boolean(document.querySelector('#review-queue-list textarea'))`, 'revisión en cola');
    await js(`const field = document.querySelector('#review-queue-list textarea'); field.value = 'Borrador exclusivo de cola';
      field.dispatchEvent(new Event('input', { bubbles:true }))`);
    await openSourceReport();
    await js(`[...document.querySelectorAll('#sections button')].find(b => b.textContent.includes('Factor 1')).click()`);
    await wait(`!document.getElementById('editor-review-box').hidden`, 'editor de revisión');
    await js(`const field = document.getElementById('editor-review-obs'); field.value = 'Borrador exclusivo de editor';
      field.dispatchEvent(new Event('input', { bubbles:true }))`);
    await click('#refresh-reports-btn');
    await wait(`document.getElementById('status').innerText.includes('Informes actualizados')`, 'vista actualizada');
    assert.equal(await page.eval(`document.getElementById('editor-review-obs').value`), 'Borrador exclusivo de editor');
    assert.equal(await page.eval(`document.querySelector('#review-queue-list textarea').value`), 'Borrador exclusivo de cola');
    await js(`[...document.querySelectorAll('#sections button')].find(b => b.getAttribute('aria-current') !== 'true').click()`);
    assert.equal(await page.eval(`document.getElementById('editor-review-obs').value`), '');
    await js(`[...document.querySelectorAll('#sections button')].find(b => b.textContent.includes('Factor 1')).click()`);
    assert.equal(await page.eval(`document.getElementById('editor-review-obs').value`), 'Borrador exclusivo de editor');
    srv.setFault({ action: 'siac43SectionDecision', delayMs: 500, code: 'UNREACHABLE' });
    await click('#btn-editor-return');
    await wait(`document.getElementById('confirm-dialog').open`, 'confirmar devolución de prueba');
    await click('#confirm-dialog-accept');
    await wait(`document.getElementById('btn-editor-return').disabled`, 'decisión en vuelo');
    assert.equal(await page.eval(`document.getElementById('editor-review-obs').readOnly`), true, 'protege la observación confirmada');
    await wait(`!document.getElementById('error').hidden && !document.getElementById('btn-editor-return').disabled`, 'decisión fallida');
    assert.equal(await page.eval(`document.getElementById('editor-review-obs').readOnly`), false);
    assert.equal(await page.eval(`document.getElementById('editor-review-obs').value`), 'Borrador exclusivo de editor');
    assert.equal(await page.eval(`document.querySelector('#review-queue-list textarea').value`), 'Borrador exclusivo de cola');
  });
});

async function prepareProgramNotice(fixture) {
  const { login, logout, click, js, wait } = fixture;
  await login('siac44fundadordemo@gmail.com');
  assert.equal(await fixture.page.eval(`Boolean(document.querySelector('#tab-reports #program-form, #tab-reports #btn-program-request-new'))`), false);
  await click('#nav-admin');
  await click('#admin-subtab-programs');
  await click('#admin-programs-panel #btn-program-request-new');
  await js(`document.getElementById('program-level').value = 'posgrado';
    document.getElementById('program-faculty').value = 'fac-ing';
    document.getElementById('program-name').value = 'Especialización en Gobernanza Digital';
    document.getElementById('program-request-reason').value = 'Justificación académica de la fixture';
    document.getElementById('program-form').requestSubmit()`);
  await wait(`!document.getElementById('program-request-modal').open &&
    document.getElementById('status').innerText.includes('Solicitud guardada')`, 'solicitud en diario local');
  assert.doesNotMatch(await fixture.page.eval(`document.getElementById('admin-programs-table-host').textContent`), /Gobernanza Digital/);
  await click('#admin-subtab-approvals');
  assert.match(await fixture.page.eval(`document.getElementById('approvals-pending-list').innerText`), /Gobernanza Digital/);
  assert.equal(await fixture.page.eval(`Boolean(document.querySelector('#approvals-pending-list .btn-req-approve'))`), false);
  await logout();
  await login('planeacion.ucc@gmail.com');
}

async function openProgramNotice({ click, js, wait }) {
  await click('#notify-bell');
  await wait(`[...document.querySelectorAll('#notify-list [data-read="false"]')].some(n => n.innerText.includes('Especialización en Gobernanza Digital'))`,
    'aviso de programa no leído');
  await js(`[...document.querySelectorAll('#notify-list [data-read="false"]')].find(n =>
    n.innerText.includes('Especialización en Gobernanza Digital')).querySelector('.notify-open-btn').click()`);
}

for (const code of ['NOT_FOUND', 'FORBIDDEN']) {
  test(`Ronda 1b: lectura ${code} posterior al guardado suspende entrada y cierra la vista`, chromiumGate, async () => {
    await withReviewFixture(async ({ srv, page, js, wait, login, openAuthorTask, click }) => {
      await login('autor.ing@gmail.com');
      await openAuthorTask();
      srv.resetRpcLog();
      srv.setFault({ action: 'getReport', delayMs: 850, code });
      await js(`const f = document.getElementById('content'); f.value = 'Guardado antes de perder acceso';
        f.dispatchEvent(new Event('input', {bubbles:true})); document.getElementById('content-form').requestSubmit()`);
      await waitFor(() => srv.getRpcLog().some(c => c.action === 'getReport' && !c.completed), 'relectura protegida en vuelo');
      assert.equal(await page.eval(`document.getElementById('content').readOnly`), true, 'impide pérdida de nueva entrada durante la relectura');
      await wait(`document.getElementById('report-space').hidden && !document.getElementById('error').hidden`, 'informe retirado');
      assert.equal(await page.eval(`document.getElementById('content').value`), '');
      assert.equal(await page.eval(`document.getElementById('section-title').textContent`), '', 'no conserva texto del informe en el DOM oculto');
      assert.match(await page.eval(`document.getElementById('status').innerText`), /Contenido guardado/);
      await click('#error-retry-btn');
      await wait(`document.getElementById('error').hidden && document.body.dataset.siacReady === '1'`, 'actualización posterior');
      assert.equal(await page.eval(`document.getElementById('report-space').hidden`), true, 'la relectura no reabre el informe retirado');
      assert.equal(srv.getRpcLog().filter(c => c.action === 'saveContent').length, 1);
    });
  });
}

test('Ronda 1b: borrador posterior al guardado solo vuelve tras una apertura autorizada explícita', chromiumGate, async () => {
  await withReviewFixture(async ({ srv, page, js, wait, login, openAuthorTask, click }) => {
    await login('autor.ing@gmail.com');
    await openAuthorTask();
    srv.setFault({ action: 'saveContent', delayMs: 500 });
    await js(`const f = document.getElementById('content');
      const realFetch = window.fetch;
      window.fetch = async (...args) => {
        const response = await realFetch(...args);
        if (args[0] !== '/__gas_run' || JSON.parse(args[1].body).args[0] !== 'siac43MyWorkspace') return response;
        window.fetch = realFetch;
        const dto = await response.json();
        dto.data.bundle.list.reports = [];
        return new Response(JSON.stringify(dto), {status:response.status});
      };
      f.value = 'Instantánea despachada'; f.dispatchEvent(new Event('input', {bubbles:true}));
      document.getElementById('content-form').requestSubmit();
      f.value = 'Texto posterior no despachado'; f.dispatchEvent(new Event('input', {bubbles:true}))`);
    await wait(`document.getElementById('report-space').hidden && !document.getElementById('save-content').disabled`, 'se retiró el acceso proyectado');
    assert.equal(await page.eval(`document.getElementById('content').value`), '');
    await click('#workspace-refresh-btn');
    await wait(`document.getElementById('status').innerText.includes('Panel actualizado')`, 'nuevo conjunto autorizado');
    assert.equal(await page.eval(`document.getElementById('report-space').hidden`), true);
    await openAuthorTask();
    assert.equal(await page.eval(`document.getElementById('content').value`), 'Texto posterior no despachado');
  });
});

test('Ronda 1b: envío rechazado conserva el borrador sin guardar', chromiumGate, async () => {
  await withReviewFixture(async ({ srv, page, js, wait, login, openAuthorTask, saveFixtureText, sendSection }) => {
    await login('autor.ing@gmail.com');
    await openAuthorTask();
    await saveFixtureText();
    await js(`const f = document.getElementById('content'); f.value = 'Borrador a recuperar al fallar';
      f.dispatchEvent(new Event('input', {bubbles:true}))`);
    srv.setFault({ action: 'siac43SectionDecision', code: 'UNREACHABLE' });
    await sendSection();
    await wait(`!document.getElementById('error').hidden && !document.getElementById('content').readOnly`, 'envío fallido');
    assert.equal(await page.eval(`document.getElementById('content').value`), 'Borrador a recuperar al fallar');
    assert.equal(await page.eval(`document.getElementById('editor-dirty-notice').hidden`), false);
  });
});

test('Ronda 1b: al finalizar guardado A, B sigue ocupado y no puede enviarse', chromiumGate, async () => {
  await withReviewFixture(async ({ srv, page, browser, js, wait, login, openAuthorTask }) => {
    await login('autor.ing@gmail.com');
    await openAuthorTask();
    browser.setNextDialogAccept(true);
    srv.resetRpcLog();
    srv.setFault({ action: 'saveContent', delayMs: 850, code: 'UNREACHABLE' });
    await js(`const f = document.getElementById('content'); f.value = 'Guardado A';
      f.dispatchEvent(new Event('input', {bubbles:true})); document.getElementById('content-form').requestSubmit()`);
    await waitFor(() => srv.getRpcLog().some(c => c.action === 'saveContent' && !c.completed), 'guardado A');
    // El autor de la fixture tiene autoridad heredada sobre las hijas de Factor 1.
    await js(`const a = document.querySelector('#sections [aria-current="true"]').closest('li');
      a.nextElementSibling.querySelector('button').click()`);
    await wait(`!document.getElementById('content').readOnly`, 'hija editable');
    srv.setFault({ action: 'saveContent', delayMs: 1800, code: 'UNREACHABLE' });
    await js(`const f = document.getElementById('content'); f.value = 'Guardado B';
      f.dispatchEvent(new Event('input', {bubbles:true})); document.getElementById('content-form').requestSubmit()`);
    await waitFor(() => srv.getRpcLog().filter(c => c.action === 'saveContent').length === 2, 'guardado B');
    await waitFor(() => srv.getRpcLog().filter(c => c.action === 'saveContent').filter(c => c.completed).length === 1, 'A termina antes de B');
    await wait(`!document.getElementById('error').hidden`, 'fallo de A publicado');
    assert.equal(await page.eval(`document.getElementById('save-content').disabled && document.getElementById('save-content').getAttribute('aria-busy') === 'true'`), true);
    await js(`const save = document.getElementById('save-content');
      save.disabled = false;
      document.getElementById('btn-send-review').dispatchEvent(new MouseEvent('click', {bubbles:true}));
      save.disabled = true`);
    assert.equal(await page.eval(`document.getElementById('confirm-dialog').open`), false);
    await wait(`!document.getElementById('save-content').disabled`, 'B devuelve el control');
  });
});

test('Ronda 1b: alta confirmada consume el título aun si falla su relectura', chromiumGate, async () => {
  await withReviewFixture(async ({ srv, page, js, wait, login, openSourceReport, configureNewReport, click }) => {
    await login('siac44fundadordemo@gmail.com');
    await openSourceReport();
    await configureNewReport('Alta confirmada con relectura fallida');
    srv.resetRpcLog();
    srv.setFault({ action: 'siac43MyWorkspace', code: 'UNREACHABLE' });
    await js(`document.getElementById('report-form').requestSubmit()`);
    await wait(`!document.getElementById('error').hidden && document.getElementById('status').innerText.includes('Informe creado')`, 'alta confirmada y advertencia');
    assert.equal(await page.eval(`document.getElementById('report-title').value`), '');
    await click('#error-retry-btn');
    await wait(`document.body.dataset.siacReady === '1' && document.getElementById('error').hidden`, 'solo relectura');
    assert.equal(srv.getRpcLog().filter(c => c.action === 'createReport').length, 1);
    assert.doesNotMatch(await page.eval(`document.getElementById('active-report').innerText`), /Alta confirmada/);
  });
});

test('Ronda 1b: fallar la segunda lectura del historial no anuncia éxito', chromiumGate, async () => {
  await withReviewFixture(async ({ srv, page, click, wait, login }) => {
    await login('siac44fundadordemo@gmail.com');
    await click('#nav-admin');
    await click('#admin-subtab-history');
    srv.resetRpcLog();
    srv.setFault({ action: 'siac43MyWorkspace', code: 'UNREACHABLE' });
    await click('#admin-history-refresh-btn');
    await wait(`!document.getElementById('error').hidden`, 'fallo de lectura compuesta');
    assert.doesNotMatch(await page.eval(`document.getElementById('status').innerText`), /Historial actualizado/);
    assert.match(await page.eval(`document.getElementById('error').innerText`), /conexión/);
    await click('#error-retry-btn');
    await wait(`document.getElementById('status').innerText.includes('Historial actualizado')`, 'reintenta actualización compuesta');
    assert.equal(srv.getRpcLog().filter(c => c.action === 'siac43UserAudit').length, 2);
  });
});

test('Ronda 1b: refresh lento obsoleto no sobrescribe el aviso de la generación nueva', chromiumGate, async () => {
  await withReviewFixture(async ({ srv, page, click, wait, login, openAuthorTask }) => {
    await login('autor.ing@gmail.com');
    await openAuthorTask();
    srv.resetRpcLog();
    srv.setFault({ action: 'siac43MyWorkspace', delayMs: 850 });
    await click('#workspace-refresh-btn');
    await waitFor(() => srv.getRpcLog().some(c => c.action === 'siac43MyWorkspace' && !c.completed), 'primer refresh en vuelo');
    srv.setFault({ action: 'getReport', code: 'UNREACHABLE' });
    await click('#refresh-reports-btn');
    await wait(`document.getElementById('error').innerText.includes('contenido del informe')`, 'segunda generación falla');
    await wait(`!document.getElementById('workspace-refresh-btn').disabled`, 'terminó generación obsoleta');
    assert.match(await page.eval(`document.getElementById('error').innerText`), /contenido del informe/);
    assert.doesNotMatch(await page.eval(`document.getElementById('status').innerText`), /Panel actualizado/);
  });
});

test('Ronda 1b: los renders concurrentes conservan foco por solicitud y aviso sin robarlo', chromiumGate, async () => {
  await withReviewFixture(async fixture => {
    const { srv, page, click, js, wait } = fixture;
    await prepareProgramNotice(fixture);
    srv.setFault({ action: 'siac43MyWorkspace', delayMs: 650 });
    await click('#workspace-refresh-btn');
    await openProgramNotice(fixture);
    await wait(`document.getElementById('status').innerText.includes('Panel actualizado')`, 'render de solicitudes concurrente');
    assert.match(await page.eval(`document.activeElement.dataset.programRequestId ? document.activeElement.innerText : ''`), /Especialización en Gobernanza Digital/);
    await click('#nav-workspace');
    await click('#notify-bell');
    const focusedNotice = `
      [...document.querySelectorAll('#notify-list .notify-item')].find(n => n.innerText.includes('Especialización en Gobernanza Digital')).querySelector('.notify-open-btn').focus()
    `;
    await click('#workspace-refresh-btn');
    await js(focusedNotice);
    await wait(`document.getElementById('status').innerText.includes('Panel actualizado')`, 'render del panel');
    assert.match(await page.eval(`document.activeElement.closest('[data-dedupe-key]')?.innerText || ''`), /Especialización en Gobernanza Digital/);
    await click('#workspace-refresh-btn');
    await js(`document.getElementById('notify-close-btn').focus()`);
    await wait(`document.getElementById('status').innerText.includes('Panel actualizado')`, 'otro foco elegido');
    assert.equal(await page.eval(`document.activeElement.id`), 'notify-close-btn');
  });
});

for (const base of ['divergente', 'sin revisión de sección']) {
test(`Ronda 1c: un borrador apartado con base ${base} solo se recupera por separado`, chromiumGate, async () => {
  await withReviewFixture(async ({ srv, page, js, wait, login, openAuthorTask, click }) => {
    await login('autor.ing@gmail.com');
    await openAuthorTask();
    srv.resetRpcLog();
    srv.setFault({ action: 'saveContent', delayMs: 500 });
    const divergent = base === 'divergente';
    const freshText = divergent ? 'Versión guardada por otra persona' : 'Base confirmada';
    await js(`const field = document.getElementById('content');
      const realFetch = window.fetch;
      const divergent = ${divergent};
      let omittedAccess = false;
      let targetSection;
      window.fetch = async (...args) => {
        if (args[0] !== '/__gas_run') return realFetch(...args);
        const [action, command] = JSON.parse(args[1].body).args;
        if (action === 'saveContent') targetSection = command.sectionId;
        const response = await realFetch(...args);
        if (!['saveContent', 'siac43MyWorkspace', 'getReport', 'workflowGet'].includes(action)) return response;
        const dto = await response.json();
        if (dto.ok && action === 'saveContent' && !divergent) delete dto.data.sectionRevision;
        if (dto.ok && action === 'siac43MyWorkspace' && !omittedAccess) {
          dto.data.bundle.list.reports = [];
          omittedAccess = true;
        }
        if (dto.ok && omittedAccess && divergent && action === 'workflowGet') dto.data.revision++;
        if (dto.ok && omittedAccess && action === 'getReport') {
          const section = dto.data.sections.find(s => s.id === targetSection);
          if (divergent) {
            section.revision++;
            section.content = 'Versión guardada por otra persona';
          } else delete section.revision;
        }
        return new Response(JSON.stringify(dto), {status:response.status});
      };
      field.value = 'Base confirmada'; field.dispatchEvent(new Event('input', {bubbles:true}));
      document.getElementById('content-form').requestSubmit();
      field.value = 'Borrador local no guardado'; field.dispatchEvent(new Event('input', {bubbles:true}))`);
    await wait(`document.getElementById('report-space').hidden && !document.getElementById('save-content').disabled`, 'acceso apartado');
    assert.equal(await page.eval(`document.body.innerText.includes('Borrador local no guardado')`), false);
    await click('#workspace-refresh-btn');
    await wait(`document.getElementById('status').innerText.includes('Panel actualizado')`, 'autoridad proyectada otra vez');
    await openAuthorTask();
    assert.equal(await page.eval(`document.getElementById('content').value`), freshText);
    assert.equal(await page.eval(`document.getElementById('editor-dirty-notice').hidden`), true);
    assert.equal(await page.eval(`document.getElementById('editor-draft-recovery-text').value`), '', 'no muestra el borrador sin acción explícita');
    await click('#editor-draft-recovery summary');
    await wait(`document.getElementById('editor-draft-recovery-text').value === 'Borrador local no guardado'`, 'copia local separada');
    assert.equal(await page.eval(`document.getElementById('editor-draft-recovery-text').readOnly`), true);
    assert.equal(await page.eval(`document.getElementById('content').value`), freshText);
    await js(`document.querySelector('#sections [aria-current="true"]').closest('li').nextElementSibling.querySelector('button').click()`);
    assert.equal(await page.eval(`!document.getElementById('editor-draft-recovery-text') || !document.getElementById('editor-draft-recovery-text').value`), true);
    assert.equal(srv.getRpcLog().filter(c => c.action === 'saveContent').length, 1);
  });
});
}

for (const code of ['FORBIDDEN', 'NOT_FOUND']) {
  test(`Ronda 1c: rechazo ${code} de un envío anterior no cierra A reabierto`, chromiumGate, async () => {
    await withReviewFixture(async ({ srv, page, browser, js, wait, login, openAuthorTask, saveFixtureText, sendSection }) => {
      await login('autor.ing@gmail.com');
      await openAuthorTask();
      await saveFixtureText();
      const originalTitle = await page.eval(`document.getElementById('section-title').textContent`);
      const originalBase = await page.eval(`document.getElementById('content').value`);
      await js(`const field = document.getElementById('content');
        field.value = 'Borrador apartado por el envío anterior'; field.dispatchEvent(new Event('input', {bubbles:true}))`);
      browser.setNextDialogAccept(true);
      srv.resetRpcLog();
      srv.setFault({ action: 'siac43SectionDecision', delayMs: 1800, code });
      await sendSection();
      await waitFor(() => srv.getRpcLog().some(c => c.action === 'siac43SectionDecision' && !c.completed), 'envío A pendiente');
      await js(`document.querySelector('#sections [aria-current="true"]').closest('li').nextElementSibling.querySelector('button').click()`);
      assert.notEqual(await page.eval(`document.getElementById('section-title').textContent`), originalTitle);
      await js(`document.querySelector('#sections [aria-current="true"]').closest('li').previousElementSibling.querySelector('button').click()`);
      // Reabrir realmente: no solo retornar al mismo botón de la lista.
      await js(`const picker = document.getElementById('open-report'); const id = picker.value;
        picker.value = ''; picker.dispatchEvent(new Event('change', {bubbles:true}));
        picker.value = id; picker.dispatchEvent(new Event('change', {bubbles:true}))`);
      await wait(`!document.getElementById('report-space').hidden`, 'A vuelto a leer');
      await js(`[...document.querySelectorAll('#sections button')].find(b => b.firstElementChild.textContent === ${JSON.stringify(originalTitle)}).click()`);
      assert.ok(srv.getRpcLog().some(c => c.action === 'siac43SectionDecision' && !c.completed), 'A se reabrió antes del rechazo');
      await waitFor(() => srv.getRpcLog().some(c => c.action === 'siac43SectionDecision' && c.completed), 'rechazo de escritura');
      await wait(`!document.getElementById('btn-send-review').disabled`, 'terminó el envío anterior');
      assert.equal(await page.eval(`document.getElementById('report-space').hidden`), false);
      assert.equal(await page.eval(`document.getElementById('section-title').textContent`), originalTitle);
      assert.equal(await page.eval(`document.getElementById('content').value`), originalBase);
      assert.equal(await page.eval(`document.getElementById('error').hidden`), true, 'no publica el rechazo como error del informe reabierto');
      assert.match(await page.eval(`document.getElementById('toast-region').innerText`), /envío anterior/i);
      await js(`document.querySelector('#editor-draft-recovery summary').click()`);
      await wait(`document.getElementById('editor-draft-recovery-text').value === 'Borrador apartado por el envío anterior'`, 'borrador disponible por separado');
    });
  });
}

test('Ronda 1c: alta confirmada se anuncia una sola vez sin borrar el fallo de relectura más reciente', chromiumGate, async () => {
  await withReviewFixture(async ({ srv, page, js, wait, login, openSourceReport, configureNewReport, click }) => {
    await login('siac44fundadordemo@gmail.com');
    await openSourceReport();
    const source = await page.eval(`document.getElementById('active-report').textContent`);
    await configureNewReport('Alta con actualización sustituida');
    srv.resetRpcLog();
    srv.setFault({ action: 'siac43MyWorkspace', delayMs: 850 });
    await js(`document.getElementById('report-form').requestSubmit()`);
    await waitFor(() => srv.getRpcLog().some(c => c.action === 'siac43MyWorkspace' && !c.completed), 'refresco propio en vuelo');
    srv.setFault({ action: 'getReport', code: 'UNREACHABLE' });
    await click('#refresh-reports-btn');
    await wait(`document.getElementById('error').innerText.includes('contenido del informe')`, 'fallo de generación más reciente');
    await waitFor(() => srv.getRpcLog().find(c => c.action === 'siac43MyWorkspace')?.completed, 'refresco del alta sustituido y entregado');
    await wait(`document.getElementById('toast-region').innerText.includes('Informe creado')`, 'acuse de escritura separado');
    assert.match(await page.eval(`document.getElementById('error').innerText`), /contenido del informe/);
    const toasts = await page.eval(`[...document.querySelectorAll('#toast-region .toast-success')].map(n => n.innerText)`);
    assert.equal(toasts.filter(text => text.includes('Informe creado')).length, 1, JSON.stringify(toasts));
    assert.equal(await page.eval(`document.getElementById('active-report').textContent`), source);
    assert.equal(await page.eval(`document.getElementById('report-title').value`), '');
    await click('#error-retry-btn');
    await wait(`document.getElementById('error').hidden && document.body.dataset.siacReady === '1'`, 'solo relectura recuperada');
    assert.equal(srv.getRpcLog().filter(c => c.action === 'createReport').length, 1);
  });
});

for (const rejection of ['FORBIDDEN', 'NOT_FOUND']) {
test(`UI2 revisión: ${rejection} en la apertura actual bloquea recuperación y escritura hasta revalidar`, chromiumGate, async () => {
  await withReviewFixture(async ({ srv, page, browser, js, click, wait, login, openAuthorTask, saveFixtureText, sendSection }) => {
    await login('autor.ing@gmail.com');
    await openAuthorTask();
    await saveFixtureText();
    await js(`const field = document.getElementById('content');
      field.value = 'Borrador no confirmado de esta apertura'; field.dispatchEvent(new Event('input', {bubbles:true}))`);
    browser.setNextDialogAccept(true);
    srv.setFault({ action:'siac43SectionDecision', code:rejection });
    await sendSection();
    await wait(`!document.getElementById('error').hidden`, 'envío rechazado');
    assert.equal(await page.eval(`document.getElementById('content').readOnly && !document.getElementById('editor-draft-recovery')`), true);
    srv.resetRpcLog();
    await js(`document.getElementById('content-form').requestSubmit();
      document.getElementById('btn-send-review').dispatchEvent(new MouseEvent('click', {bubbles:true}))`);
    assert.equal(await page.eval(`document.getElementById('confirm-dialog').open`), false);
    assert.equal(srv.getRpcLog().filter(c => ['saveContent','siac43SectionDecision'].includes(c.action)).length, 0);
    srv.setFault({ action:'getReport', code:'UNREACHABLE' });
    await click('#refresh-reports-btn');
    await wait(`document.getElementById('error').innerText.includes('contenido del informe')`, 'falló la revalidación');
    assert.equal(await page.eval(`document.getElementById('content').readOnly && !document.getElementById('editor-draft-recovery')`), true);
    await click('#refresh-reports-btn');
    await wait(`!document.getElementById('content').readOnly && Boolean(document.getElementById('editor-draft-recovery'))`, 'lectura autorizada posterior');
    await click('#editor-draft-recovery summary');
    await wait(`document.getElementById('editor-draft-recovery-text').value.includes('Borrador no confirmado')`, 'copia separada después de revalidar');
  });
});
}

test('UI2 revisión: una apertura demorada tras el alta no borra el fallo de un refresh más nuevo', chromiumGate, async () => {
  await withReviewFixture(async ({ srv, page, js, click, wait, login, openSourceReport, configureNewReport }) => {
    await login('siac44fundadordemo@gmail.com');
    await openSourceReport();
    const source = await page.eval(`document.getElementById('active-report').textContent`);
    await configureNewReport('Alta con apertura demorada');
    await js(`const original = window.fetch;
      let created;
      let release;
      window.__releaseCreateFixture = () => release();
      window.fetch = async (...args) => {
        const response = await original(...args);
        if (args[0] !== '/__gas_run') return response;
        const [action, input] = JSON.parse(args[1].body).args;
        if (action === 'createReport') {
          const result = await response.json();
          created = result.data?.id;
          return new Response(JSON.stringify(result), {status:response.status});
        }
        if (created && action === 'getReport' && input.reportId === created) {
          await new Promise(resolve => { release = resolve; window.__createOpenWaiting = true; });
        }
        return response;
      };
      document.getElementById('report-form').requestSubmit()`);
    await wait(`window.__createOpenWaiting === true`, 'apertura del informe ya confirmada, en vuelo');
    srv.setFault({ action:'siac43MyWorkspace', code:'UNREACHABLE' });
    await click('#refresh-reports-btn');
    await wait(`document.getElementById('error').innerText.includes('conexión')`, 'fallo del refresh nuevo');
    await js(`window.__releaseCreateFixture()`);
    await wait(`document.getElementById('toast-region').innerText.includes('Informe creado')`, 'acuse del alta conservado');
    assert.match(await page.eval(`document.getElementById('error').innerText`), /conexión/);
    assert.equal(await page.eval(`document.getElementById('active-report').textContent`), source);
    assert.equal(srv.getRpcLog().filter(c => c.action === 'createReport').length, 1);
  });
});

test('UI2 revisión: dos envíos rechazados conservan ambas copias del mismo ámbito', chromiumGate, async () => {
  await withReviewFixture(async ({ srv, page, browser, js, click, wait, login, openAuthorTask, saveFixtureText, sendSection }) => {
    await login('autor.ing@gmail.com');
    await openAuthorTask();
    await saveFixtureText();
    browser.setNextDialogAccept(true);
    for (const [i, draft] of ['Primera copia local apartada','Segunda copia local apartada'].entries()) {
      await js(`const field = document.getElementById('content');
        field.value = ${JSON.stringify(draft)}; field.dispatchEvent(new Event('input', {bubbles:true}))`);
      srv.setFault({ action:'siac43SectionDecision', delayMs:i ? 650 : 0, code:'NOT_FOUND' });
      await sendSection();
      if (i) {
        await js(`const current = document.querySelector('#sections [aria-current="true"]').closest('li');
          current.nextElementSibling.querySelector('button').click();
          document.querySelector('#sections [aria-current="true"]').closest('li').previousElementSibling.querySelector('button').click()`);
        await wait(`document.getElementById('toast-region').innerText.includes('envío anterior')`, 'segundo rechazo tardío');
      } else {
        await wait(`!document.getElementById('error').hidden`, 'primer rechazo');
        await click('#refresh-reports-btn');
        await wait(`document.getElementById('status').innerText.includes('Informes actualizados')`, 'revalidación de la primera copia');
      }
    }
    await click('#editor-draft-recovery summary');
    await wait(`Boolean(document.getElementById('editor-draft-recovery-text')?.value)`, 'copias consultadas');
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('#editor-draft-recovery textarea')].map(f => f.value)`),
      ['Primera copia local apartada','Segunda copia local apartada']);
  });
});

test('UI2: el editor fijo no muestra estados ni comentarios vivos y conserva foco de teclado', chromiumGate, async () => {
  await withReviewFixture(async ({ page, js, wait, login, openSourceReport }) => {
    await js(`const original = window.fetch;
      const edition = 'edicion-fija-fixture';
      const shadow = 'otra-edicion-fixture';
      let liveEdition;
      window.fetch = async (...args) => {
        if (args[0] !== '/__gas_run') return original(...args);
        const body = JSON.parse(args[1].body);
        const [action, input] = body.args;
        if (action === 'evidenceList' && input.editionId === edition) {
          return new Response(JSON.stringify({ok:true,data:{items:[]}}));
        }
        if (action === 'workflowGet' && input.editionId === edition) body.args[1] = { reportId: input.reportId };
        if (action === 'workflowReadEdition') body.args.splice(0, 2, 'getReport', {reportId: input.reportId, editionId: liveEdition, source:'live'});
        const response = await original(args[0], {...args[1],body:JSON.stringify(body)});
        if (!['workflowGet','workflowReadEdition','siac43MyWorkspace'].includes(action)) return response;
        const result = await response.json();
        if (!result.ok) return new Response(JSON.stringify(result));
        const data = result.data;
        if (action === 'siac43MyWorkspace') {
          for (const report of data.summary.programs) {
            for (const section of report.sectionDetails) Object.assign(section, {
              status:'aprobado', observation:'OBSERVACIÓN VIVA QUE NO CORRESPONDE',
              comments:[{observation:'COMENTARIO VIVO QUE NO CORRESPONDE'}],
            });
          }
        } else if (action === 'workflowGet') {
          liveEdition = data.editionId;
          data.editions = [
            { editionId:edition, state:'Validado', decisions:[{transition:'validate', observation:'Observación de la edición seleccionada'}] },
            { editionId:shadow, state:'Aprobado', decisions:[{transition:'approve', observation:'OTRA EDICIÓN NO SELECCIONADA'}] },
          ];
          if (input.editionId === edition) Object.assign(data,{editionId:edition, source:'frozen', state:'Validado', transitions:[]});
        } else {
          Object.assign(data,{editionId:edition,source:'frozen'});
          data.sections[1].content = 'Contenido fijo de prueba';
          data.sections[1].title = 'Sección fija de la fixture';
        }
        return new Response(JSON.stringify(result), {status:response.status});
      }`);
    await login('planeacion.ucc@gmail.com');
    await openSourceReport();
    await js(`document.getElementById('workflow-panel').open = true;
      const picker = document.getElementById('workflow-edition'); picker.value = 'edicion-fija-fixture';
      picker.dispatchEvent(new Event('change', {bubbles:true}))`);
    await wait(`document.getElementById('workflow-summary').innerText.includes('Envío fijo')`, 'vista congelada');
    await js(`const target = [...document.querySelectorAll('#sections button')]
      .find(b => b.firstElementChild.textContent === 'Sección fija de la fixture');
      target.focus()`);
    assert.match(await page.eval(`document.activeElement.textContent`), /Sección fija de la fixture/);
    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    await wait(`document.getElementById('section-title').textContent === 'Sección fija de la fixture'`, 'sección seleccionada con Espacio');
    const editor = await page.eval(`({
      focus: document.activeElement.id,
      section: document.getElementById('section-detail').innerText,
      index: document.getElementById('sections').innerText,
      history: document.getElementById('workflow-active').innerText,
      content: document.getElementById('content').value,
      readOnly: document.getElementById('content').readOnly,
    })`);
    assert.doesNotMatch(editor.section, /OBSERVACIÓN VIVA|COMENTARIO VIVO|Estado: Aprobado/);
    assert.doesNotMatch(editor.index, /\bAprobado\b/);
    assert.match(editor.section, /no disponible para esta edición/);
    assert.match(editor.history, /Observación de la edición seleccionada/);
    assert.doesNotMatch(editor.history, /OTRA EDICIÓN NO SELECCIONADA/);
    assert.equal(editor.content, 'Contenido fijo de prueba');
    assert.equal(editor.readOnly, true);
    assert.equal(editor.focus, 'section-title');
  });
});

test('UI2: navegación superior V6, guía de cinco estados y catálogo según rol', chromiumGate, async () => {
  await withReviewFixture(async ({ srv, page, login, logout }) => {
    await login('siac44fundadordemo@gmail.com');
    assert.deepEqual(await page.eval(`(() => {
      const tabs = document.querySelector('#workspace > nav[role=tablist]');
      return tabs ? [...tabs.children].map(t => t.textContent.trim()) : [];
    })()`), ['Mi espacio', 'Informes', 'Matriz institucional', 'Administración']);
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('#workspace-status-guide tbody tr')]
      .filter(row => row.getClientRects().length).map(row => row.cells[0].querySelector('.status-badge')?.lastChild.textContent.trim())`),
    ['Pendiente', 'En elaboración', 'En revisión', 'Requiere ajustes', 'Aprobado']);
    assert.deepEqual(srv.getRpcLog().filter(c => c.method === 'rpc').map(c => [c.action, c.includeBundle]),
      [['siac43MyWorkspace', true]]);
    assert.equal(await page.eval(`document.querySelectorAll('#workspace-programs-host tbody tr').length`), 22);
    await logout();
    await login('autor.ing@gmail.com');
    assert.doesNotMatch(await page.eval(`document.getElementById('workspace-programs-host').innerText`), /Derecho/);
    assert.equal(await page.eval(`document.getElementById('nav-admin').hidden`), true);
    assert.match(await page.eval(`document.getElementById('workspace-programs-host').innerText`), /Ingeniería de Sistemas/);
  });
});

test('UI2: cambiar de programa con texto sin guardar respeta cancelar y conserva macroestructuras', chromiumGate, async () => {
  await withReviewFixture(async ({ srv, browser, page, js, wait, login, logout, click, openAuthorTask, configureNewReport }) => {
    await js(`const original = window.fetch;
      window.fetch = async (...args) => {
        const response = await original(...args);
        if (args[0] !== '/__gas_run' || JSON.parse(args[1].body).args[0] !== 'siac43MyWorkspace') return response;
        const dto = await response.json();
        // Segundo programa sintético sin informes; la edición de Ingeniería sigue siendo real.
        if (dto.ok && !dto.data.profile.isAdmin) dto.data.institutionalPrograms.push({
          id: 'fixture-otro-programa', name: 'Programa vacío de la fixture', levelId: 'pregrado', facultyId: 'fac-ing',
        });
        return new Response(JSON.stringify(dto), { status:response.status });
      }`);
    await login('autor.ing@gmail.com');
    await openAuthorTask();
    const filter = await page.eval(`document.getElementById('filter-program').value`);
    const title = await page.eval(`document.getElementById('active-report').textContent`);
    assert.match(await page.eval(`document.getElementById('report-context').textContent`), /Ingeniería de Sistemas/);
    assert.match(await page.eval(`document.getElementById('report-macro-details').textContent`), /Macroestructura: .+/);
    await js(`const editor = document.getElementById('content');
      editor.value = 'Borrador de navegación de la fixture'; editor.dispatchEvent(new Event('input', {bubbles:true}))`);
    const changeProgram = () => js(`const program = document.getElementById('filter-program');
      program.value = 'fixture-otro-programa';
      program.dispatchEvent(new Event('change', {bubbles:true}))`);
    srv.resetRpcLog();
    browser.setNextDialogAccept(false);
    await changeProgram();
    assert.deepEqual(await page.eval(`[
      document.getElementById('filter-program').value,
      document.getElementById('active-report').textContent,
      document.getElementById('content').value
    ]`), [filter, title, 'Borrador de navegación de la fixture']);
    assert.equal(srv.getRpcLog().length, 0);
    browser.setNextDialogAccept(true);
    await changeProgram();
    await wait(`document.getElementById('report-space').hidden && !document.getElementById('reports-empty-state').hidden`,
      'programa sin informes tras confirmar');
    await logout();
    await login('siac44fundadordemo@gmail.com');
    await click('#nav-reports');
    await configureNewReport('Informe sintético');
    assert.equal(await page.eval(`document.getElementById('report-macro').value`), 'alta-2025');
  });
});

test('UI2: decisiones de programa validan motivo en diálogo y recorren edición, devolución y archivo', chromiumGate, async () => {
  await withReviewFixture(async fixture => {
    const { srv, page, js, click, wait, login, logout } = fixture;
    await prepareProgramNotice(fixture);
    await openProgramNotice(fixture);
    await wait(`!document.getElementById('admin-approvals-panel').hidden`, 'solicitudes abiertas');
    srv.resetRpcLog();
    for (const button of ['.btn-req-reject', '.btn-req-return']) {
      await click('#approvals-pending-list ' + button);
      await js(`document.getElementById('confirm-dialog-reason').value = 'Corto'`);
      await click('#confirm-dialog-accept');
      assert.equal(await page.eval(`document.getElementById('confirm-dialog').open &&
        !document.getElementById('confirm-dialog-reason-error').hidden &&
        document.activeElement.id === 'confirm-dialog-reason'`), true);
      assert.equal(srv.getRpcLog().filter(c => c.action === 'siac43ProgramRequestDecide').length, 0);
      if (button === '.btn-req-reject') await click('#confirm-dialog-cancel');
    }
    await js(`document.getElementById('confirm-dialog-reason').value = 'Aclare la justificación académica del programa'`);
    await click('#confirm-dialog-accept');
    await wait(`document.getElementById('approvals-pending-list').innerText.includes('Requiere ajustes')`, 'devolución registrada');

    async function switchRole(email) {
      await logout();
      await login(email);
      await click('#nav-admin');
    }
    async function approve() {
      await click('#admin-subtab-approvals');
      await click('#approvals-pending-list .btn-req-approve');
      await wait(`document.getElementById('confirm-dialog').open`, 'confirmación segunda identidad');
      await click('#confirm-dialog-accept');
      await wait(`document.getElementById('status').innerText.includes('Decisión registrada: Aprobada')`, 'solicitud aprobada');
    }
    await switchRole('siac44fundadordemo@gmail.com');
    await click('#admin-subtab-approvals');
    await click('#approvals-pending-list .btn-req-resubmit');
    await js(`document.getElementById('program-request-reason').value = 'Justificación académica ampliada';
      document.getElementById('program-form').requestSubmit()`);
    await wait(`document.getElementById('status').innerText.includes('Solicitud guardada')`, 'solicitud reenviada');
    await switchRole('planeacion.ucc@gmail.com');
    await approve();

    for (const [kind, status] of [['edit','active'], ['archive','active'], ['restore','archived']]) {
      await switchRole('siac44fundadordemo@gmail.com');
      await click('#admin-subtab-programs');
      await js(`const status = document.getElementById('admin-programs-filter-status');
        status.value = ${JSON.stringify(status)}; status.dispatchEvent(new Event('change', {bubbles:true}));
        const search = document.getElementById('admin-programs-search'); search.value = 'Gobernanza Digital';
        search.dispatchEvent(new Event('input', {bubbles:true}))`);
      await click('#admin-programs-table-host .btn-program-' + kind);
      assert.equal(await page.eval(`document.getElementById('program-request-modal').open`), true);
      if (kind === 'edit') {
        await js(`document.getElementById('program-campus').value = 'Campus sintético'`);
      }
      await js(`document.getElementById('program-request-reason').value = 'Motivo institucional de la fixture';
        document.getElementById('program-form').requestSubmit()`);
      await wait(`document.getElementById('status').innerText.includes('Solicitud guardada')`, 'solicitud de ' + kind);
      await switchRole('planeacion.ucc@gmail.com');
      await approve();
    }
    await click('#admin-subtab-history');
    assert.match(await page.eval(`document.getElementById('admin-history-table-host').innerText`), /Restauración.*Gobernanza Digital/);
    await switchRole('siac44fundadordemo@gmail.com');
    await click('#notify-bell');
    assert.match(await page.eval(`document.getElementById('notify-list').innerText`), /Gobernanza Digital/);
  });
});

test('UI2: el informe protegido explica por qué no se puede archivar', chromiumGate, async () => {
  await withReviewFixture(async ({ page, login, logout, openAuthorTask, saveFixtureText, sendSection, wait, openSourceReport }) => {
    await login('autor.ing@gmail.com');
    await openAuthorTask();
    await saveFixtureText();
    await sendSection();
    await wait(`document.getElementById('status').innerText.includes('Sección enviada')`, 'sección en revisión');
    await logout();
    await login('siac44fundadordemo@gmail.com');
    await openSourceReport();
    assert.equal(await page.eval(`document.getElementById('btn-archive-report').hidden`), true);
    assert.match(await page.eval(`document.getElementById('report-archive-note')?.innerText || ''`), /secciones en revisión|secciones aprobadas/i);
  });
});

test('Ronda UX: aviso de programa abre Solicitudes, enfoca el registro exacto y recién marca leído', chromiumGate, async () => {
  await withReviewFixture(async fixture => {
    const { srv, page, js, click, wait, login, logout } = fixture;
    await prepareProgramNotice(fixture);
    await js(`const rpcFetch = window.fetch;
      window.fetch = (...args) => {
        if (args[0] === '/__gas_run' && JSON.parse(args[1].body).args[0] === 'siac43NotifyAck') {
          window.__focusAtAck = document.activeElement.innerText;
        }
        return rpcFetch(...args);
      }`);
    srv.resetRpcLog();
    await openProgramNotice(fixture);
    await wait(`document.getElementById('notify-drawer').hidden`, 'panel cerrado tras apertura');
    assert.equal(await page.eval(`!document.getElementById('admin-approvals-panel').hidden &&
      document.getElementById('tab-admin').hidden === false`), true);
    assert.match(await page.eval(`document.activeElement.innerText`), /Especialización en Gobernanza Digital/);
    await waitFor(() => srv.getRpcLog().some(c => c.action === 'siac43NotifyAck'), 'acuse tras abrir el destino');
    assert.match(await page.eval(`window.__focusAtAck`), /Especialización en Gobernanza Digital/);
    await click('#approvals-pending-list .btn-req-approve');
    await wait(`document.getElementById('confirm-dialog').open`, 'confirmación de la segunda identidad');
    await click('#confirm-dialog-accept');
    await wait(`document.getElementById('approvals-history-list').innerText.includes('Aprobada')`, 'solicitud resuelta');
    await logout();
    await login('siac44fundadordemo@gmail.com');
    await openProgramNotice(fixture);
    await wait(`document.getElementById('notify-drawer').hidden`, 'panel cerrado tras abrir resolución');
    assert.equal(await page.eval(`document.activeElement.closest('#approvals-history-list') !== null &&
      document.activeElement.innerText.includes('Especialización en Gobernanza Digital')`), true);
  });
});

test('Ronda UX: aviso de programa no se consume al cancelar cambios del editor', chromiumGate, async () => {
  await withReviewFixture(async fixture => {
    const { srv, page, browser, js, openSourceReport } = fixture;
    await prepareProgramNotice(fixture);
    await openSourceReport();
    // La fixture preexistente no hace a Planeación autor de este informe. Simula
    // únicamente el control local editable para ejercitar la guardia, sin otorgar permisos.
    await js(`const field = document.getElementById('content'); field.readOnly = false; field.value = 'Cambios de prueba sin guardar';
      field.dispatchEvent(new Event('input', { bubbles:true }))`);
    browser.setNextDialogAccept(false);
    srv.resetRpcLog();
    await openProgramNotice(fixture);
    await waitFor(() => browser.dialogs.length > 0, 'guardia de borrador');
    assert.equal(srv.getRpcLog().filter(c => c.action === 'siac43NotifyAck').length, 0);
    assert.equal(await page.eval(`!document.getElementById('notify-drawer').hidden && !document.getElementById('tab-reports').hidden`), true);
    assert.equal(await page.eval(`document.getElementById('content').value`), 'Cambios de prueba sin guardar');
  });
});

test('Ronda UX: aviso de programa no se consume si el registro no está disponible', chromiumGate, async () => {
  await withReviewFixture(async fixture => {
    const { srv, page, js, click, wait } = fixture;
    await prepareProgramNotice(fixture);
    // Mantiene los avisos del RPC real y simula una proyección sin ese registro.
    await js(`const fetchFixture = window.fetch;
      window.fetch = async (...args) => {
        const response = await fetchFixture(...args);
        if (args[0] !== '/__gas_run' || JSON.parse(args[1].body).args[0] !== 'siac43MyWorkspace') return response;
        const dto = await response.json();
        dto.data.programGovernance.requests = [];
        dto.data.bundle.programGovernance.requests = [];
        return new Response(JSON.stringify(dto), { status: response.status });
      }`);
    await click('#workspace-refresh-btn');
    await wait(`document.getElementById('status').innerText.includes('Panel actualizado')`, 'solicitud ya no proyectada');
    srv.resetRpcLog();
    await openProgramNotice(fixture);
    assert.equal(srv.getRpcLog().filter(c => c.action === 'siac43NotifyAck').length, 0);
    assert.equal(await page.eval(`!document.getElementById('notify-drawer').hidden`), true);
    assert.match(await page.eval(`document.getElementById('error').innerText`), /solicitud.*(disponible|actualice)/i);
  });
});

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code || 'CDP'}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) {
          for (const fn of set) fn(msg.params || {});
        }
      }
    });
    this.ws.addEventListener('close', () => {
      for (const { reject } of this.pending.values()) reject(new Error('Conexión CDP cerrada'));
      this.pending.clear();
    });
  }

  async connect() {
    await this.ready;
    return this;
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
    return () => this.listeners.get(method)?.delete(fn);
  }

  async eval(expression) {
    const expressionWrapper = `(async () => (${expression}))()`;
    let wrapped = expressionWrapper;
    try {
      new Script(expressionWrapper);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      wrapped = `(async () => { ${expression} })()`;
    }
    const res = await this.send('Runtime.evaluate', {
      expression: wrapped,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (res.exceptionDetails) {
      const text = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS error';
      throw new Error(text);
    }
    return res.result?.value;
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

async function waitFor(fn, label, timeoutMs = 15000, intervalMs = 80) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Timeout esperando: ${label}${lastError ? ` (${lastError.message})` : ''}`);
}

async function launchChromium() {
  const tempBase = path.join(os.tmpdir(), 'opencode');
  const userDataDir = await mkdtemp(path.join(existsSync(tempBase) ? tempBase : os.tmpdir(), 'siac43-e2e-'));
  const proc = spawn(process.env.SIAC4_CHROMIUM, [
    '--headless=new',
    '--disable-gpu',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
    '--disable-extensions',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let stderr = '';
  let launchError = null;
  proc.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  proc.on('error', err => { launchError = err; });
  let browserWsUrl;
  const started = Date.now();
  try {
    browserWsUrl = await waitFor(async () => {
      if (launchError || (proc.exitCode !== null && proc.exitCode !== 0)) {
        throw launchError || new Error(`código de salida ${proc.exitCode}`);
      }
      // Edge en Windows puede desprender el proceso de navegador del lanzador.
      const [port, endpoint] = (await readFile(path.join(userDataDir, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
      if (!/^\d+$/.test(port) || !/^\/devtools\/browser\/[\w-]+$/.test(endpoint)) return null;
      const result = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
      return result.ok ? `ws://127.0.0.1:${port}${endpoint}` : null;
    }, 'endpoint local de Chromium (DevToolsActivePort)');
  } catch (err) {
    proc.kill();
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    throw new Error(`${err.message}; lanzador=${proc.exitCode ?? proc.signalCode ?? 'activo'}; ${stderr}`);
  }
  if (process.env.SIAC43_E2E_METRICS) {
    console.log(`Chromium CDP listo en ${Date.now() - started} ms; lanzador=${proc.exitCode ?? 'activo'}`);
  }

  const cdpPort = Number(new URL(browserWsUrl).port);
  const browserCdp = await new CdpClient(browserWsUrl).connect();
  await browserCdp.send('Target.setDiscoverTargets', { discover: true });

  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  const mainTarget = targets.find(t => t.type === 'page') || targets[0];
  assert.ok(mainTarget?.webSocketDebuggerUrl, 'No se encontró target principal de página');
  const page = await new CdpClient(mainTarget.webSocketDebuggerUrl).connect();
  await page.send('Page.enable');
  await page.send('Runtime.enable');

  const dialogs = [];
  let nextDialogAccept = false;
  page.on('Page.javascriptDialogOpening', async params => {
    dialogs.push(params.message);
    try {
      await page.send('Page.handleJavaScriptDialog', { accept: nextDialogAccept });
    } catch {}
  });

  const popupTargets = [];
  browserCdp.on('Target.targetCreated', ({ targetInfo }) => {
    if (targetInfo?.type === 'page' && targetInfo.targetId !== mainTarget.id) {
      popupTargets.push(targetInfo);
    }
  });

  return {
    page,
    cdpPort,
    dialogs,
    setNextDialogAccept(val) { nextDialogAccept = Boolean(val); },
    clearPopupQueue() { popupTargets.length = 0; },
    async waitPopupAndSelect(email) {
      const info = await waitFor(async () => {
        const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
        return list.find(t => t.type === 'page' && t.id !== mainTarget.id && t.url.includes('/mock-google-oidc'));
      }, `popup OIDC para ${email}`);
      const pop = await new CdpClient(info.webSocketDebuggerUrl).connect();
      try {
        await pop.send('Runtime.enable');
        await waitFor(() => pop.eval(`Boolean(document.querySelector('[data-oidc-email="${email}"]'))`),
          `botón OIDC ${email}`);
        await pop.eval(`document.querySelector('[data-oidc-email="${email}"]').click(); return true;`);
      } finally {
        pop.close();
      }
    },
    async close() {
      page.close();
      await browserCdp.send('Browser.close').catch(() => {});
      browserCdp.close();
      proc.kill();
      await rm(userDataDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    },
  };
}

test('Compatibilidad GAS: buildPackage() de SIAC 4.3 pasa assertGasCompatibility con 0 issues y ES2020 estricto', () => {
  assert.ok(existsSync(STAGE43_SCRIPT), `Falta ${STAGE43_SCRIPT}`);
  assert.ok(existsSync(INDEX43_FILE), `Falta ${INDEX43_FILE}`);
  assert.ok(existsSync(CLIENT43_FILE), `Falta ${CLIENT43_FILE}`);

  const { buildPackage } = require(STAGE43_SCRIPT);
  const pkg = buildPackage();
  const scan = scanGasCompatibility(pkg);
  assert.equal(scan.ok, true, scan.issues.map(i => `${i.file}:${i.line}:${i.column} [${i.kind}] ${i.message}`).join('\n'));
  assert.doesNotThrow(() => assertGasCompatibility(pkg));

  const indexHtml = pkg.find(f => f.name === 'GmailIndex.html')?.bytes.toString('utf8') ?? '';
  const clientHtml = pkg.find(f => f.name === 'GmailClient.html')?.bytes.toString('utf8') ?? '';
  assert.match(indexHtml, /<\?!=\s*siacGmailIncludeClient_\(\);\s*\?>/);
  assert.doesNotMatch(clientHtml, /\?\?=|\|\|=|&&=/);
  for (const banned of FORBIDDEN_UI_TEXT) {
    assert.equal(indexHtml.includes(banned), false, `Texto prohibido en GmailIndex.html: ${banned}`);
    assert.equal(clientHtml.includes(banned), false, `Texto prohibido en GmailClient.html: ${banned}`);
  }
});

test('Chromium E2E SIAC 4.3: UCC UI, OIDC directo, 4 facultades/22 programas, Usuarios, Matriz, .work-grid + dirty() + Revisión/Aprobación', chromiumGate, async () => {
  assert.ok(existsSync(DEV43_SCRIPT), `Falta ${DEV43_SCRIPT}`);
  const { startServer } = require(DEV43_SCRIPT);
  const srv = await startServer({ port: 0, seedAutorIng: false, seedScopedCoordinator: true });
  let browser;
  try {
    browser = await launchChromium();
    const { page } = browser;
    // 1. Desktop 1366x850: carga inicial + tokens UCC + limpieza de textos
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1366, height: 850, deviceScaleFactor: 1, mobile: false,
    });
    await page.send('Page.navigate', { url: srv.url });
    await waitFor(() => page.eval(`Boolean(document.getElementById('google-signin-btn'))`), 'pantalla de ingreso');

    const visual = await page.eval(`
      const rootStyle = getComputedStyle(document.documentElement);
      const mast = document.querySelector('.masthead');
      const mastStyle = mast ? getComputedStyle(mast) : null;
      const footer = document.querySelector('.footer');
      const bodyText = document.body.innerText;
      return {
        fundadores: rootStyle.getPropertyValue('--fundadores').trim().toLowerCase(),
        mastBg: mastStyle ? mastStyle.backgroundColor : '',
        mastBorderBottom: mastStyle ? mastStyle.borderBottomColor : '',
        footerText: footer ? footer.textContent.trim() : '',
        bodyText,
        hasAdmissionInput: Boolean(document.querySelector('input[name="admissionCode"]:not([hidden])')),
      };
    `);
    assert.equal(visual.fundadores, '#002642');
    assert.equal(visual.mastBg, 'rgb(0, 38, 66)');
    assert.equal(visual.mastBorderBottom, 'rgb(0, 172, 201)');
    assert.match(visual.footerText, /Universidad Cooperativa de Colombia/);
    assert.equal(visual.hasAdmissionInput, false, 'No debe mostrar input visible de código de 43 chars');
    for (const banned of FORBIDDEN_UI_TEXT) {
      assert.equal(visual.bodyText.includes(banned), false, `Texto prohibido visible en ingreso: ${banned}`);
    }

    // Mobile 390x844 en ingreso: cero desbordamiento horizontal
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
    });
    const mobileEntry = await page.eval(`({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    })`);
    assert.ok(mobileEntry.scrollWidth <= mobileEntry.innerWidth,
      `Desbordamiento horizontal en ingreso móvil: ${mobileEntry.scrollWidth} > ${mobileEntry.innerWidth}`);

    // Volver a desktop 1366x850
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1366, height: 850, deviceScaleFactor: 1, mobile: false,
    });

    // Helper para iniciar sesión OIDC directa vía botón «Continuar con Google»
    async function loginViaGoogle(email) {
      browser.clearPopupQueue();
      await waitFor(() => page.eval(`Boolean(document.getElementById('google-signin-btn')) && !document.getElementById('entry').hidden`),
        'botón Continuar con Google visible');
      await page.eval(`document.getElementById('google-signin-btn').click(); return true;`);
      await browser.waitPopupAndSelect(email);
      await waitFor(() => page.eval(`!document.getElementById('workspace').hidden && Boolean(document.body.dataset.siacReady === '1')`),
        `espacio de trabajo listo para ${email}`);
    }

    async function logout() {
      await page.eval(`document.getElementById('logout-btn').click(); return true;`);
      await waitFor(() => page.eval(`!document.getElementById('entry').hidden && document.getElementById('workspace').hidden`),
        'regreso a pantalla de ingreso');
    }

    // 2. Ingreso directo de Planeación vía «Continuar con Google»
    await loginViaGoogle('planeacion.ucc@gmail.com');
    const postLoginText = await page.eval(`return document.body.innerText;`);
    for (const banned of FORBIDDEN_UI_TEXT) {
      assert.equal(postLoginText.includes(banned), false, `Texto prohibido tras ingreso: ${banned}`);
    }

    // 3. Informes: selector dependiente Nivel (2) -> Facultad (4) -> Programa (22) -> Ingeniería de Sistemas alta-2025
    await page.eval(`document.querySelector('[data-tab="reports"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-reports').hidden`), 'pestaña Informes');

    const taxonomyCounts = await page.eval(`
      const levels = [...document.getElementById('filter-level').options].filter(o => o.value).map(o => o.textContent.trim());
      const faculties = [...document.getElementById('filter-faculty').options].filter(o => o.value).map(o => o.textContent.trim());
      const programs = [...document.getElementById('filter-program').options].filter(o => o.value).map(o => o.textContent.trim());
      return { levels, faculties, programs };
    `);
    assert.deepEqual(taxonomyCounts.levels, ['Pregrado', 'Posgrado']);
    assert.equal(taxonomyCounts.faculties.length, 4, `Se esperaban 4 facultades: ${JSON.stringify(taxonomyCounts.faculties)}`);
    assert.equal(taxonomyCounts.programs.length, 22, `Se esperaban 22 programas: ${taxonomyCounts.programs.length}`);

    await page.eval(`
      const lvl = document.getElementById('filter-level');
      lvl.value = 'pregrado';
      lvl.dispatchEvent(new Event('change', { bubbles: true }));
      const fac = document.getElementById('filter-faculty');
      fac.value = 'fac-ing';
      fac.dispatchEvent(new Event('change', { bubbles: true }));
      const prog = document.getElementById('filter-program');
      const sysOpt = [...prog.options].find(o => o.textContent.includes('Ingeniería de Sistemas'));
      if (!sysOpt) throw new Error('No se encontró Ingeniería de Sistemas tras filtrar Pregrado -> Ingeniería');
      prog.value = sysOpt.value;
      prog.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    `);
    await waitFor(() => page.eval(`!document.getElementById('report-space').hidden && Boolean(document.querySelector('.work-grid'))`),
      'reporte alta-2025 abierto con .work-grid');

    const reportLayoutCheck = await page.eval(`
      const wg = document.querySelector('.work-grid');
      const list = document.querySelector('.work-grid .section-list');
      const editor = document.querySelector('.work-grid .editor');
      return {
        hasWorkGrid: Boolean(wg),
        sectionItems: list ? list.querySelectorAll('button').length : 0,
        hasEditor: Boolean(editor),
        activeTitle: document.getElementById('active-report')?.textContent || '',
      };
    `);
    assert.equal(reportLayoutCheck.hasWorkGrid, true);
    assert.ok(reportLayoutCheck.sectionItems > 10, 'Debe listar secciones de alta-2025 en .section-list');
    assert.equal(reportLayoutCheck.hasEditor, true);

    // Verificar móvil 390x844 dentro del espacio de trabajo
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
    });
    const mobileWork = await page.eval(`({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    })`);
    assert.ok(mobileWork.scrollWidth <= mobileWork.innerWidth,
      `Desbordamiento horizontal en workspace móvil: ${mobileWork.scrollWidth} > ${mobileWork.innerWidth}`);
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1366, height: 850, deviceScaleFactor: 1, mobile: false,
    });

    // 4. Administración -> Usuarios: invitar autor.ing@gmail.com, buscar, editar, suspender/reactivar y auditoría
    await page.eval(`document.querySelector('[data-tab="admin"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-admin').hidden`), 'pestaña Administración');

    await page.eval(`
      const form = document.getElementById('admin-invite-form');
      form.elements.email.value = 'consultor.incompleto@gmail.com';
      form.elements.fullName.value = 'Consultor Incompleto';
      form.elements.areaId.value = 'D ING';
      const roleSel = form.querySelector('.grant-role');
      roleSel.value = 'consultor';
      roleSel.dispatchEvent(new Event('change', { bubbles: true }));
      form.requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`document.getElementById('error').innerText.includes('Seleccione un programa')`),
      'aviso cuando el perfil Consultor carece de programa');
    const incompleteAdded = await page.eval(`document.getElementById('admin-users-list').innerText.includes('consultor.incompleto@gmail.com')`);
    assert.equal(incompleteAdded, false, 'No debe enviar invitación si falta informe o sección');

    // Invitar autor.ing@gmail.com con rol author en Ingeniería de Sistemas -> Factor 1 (por nombre legible)
    await page.eval(`
      const form = document.getElementById('admin-invite-form');
      form.elements.email.value = 'autor.ing@gmail.com';
      form.elements.fullName.value = 'Andrés Ramírez';
      form.elements.areaId.value = 'D ING';
      const roleSel = form.querySelector('.grant-role');
      roleSel.value = 'autor';
      roleSel.dispatchEvent(new Event('change', { bubbles: true }));
      const lvlSel = form.querySelector('.grant-level');
      lvlSel.value = 'pregrado';
      lvlSel.dispatchEvent(new Event('change', { bubbles: true }));
      const facSel = form.querySelector('.grant-faculty');
      facSel.value = 'fac-ing';
      facSel.dispatchEvent(new Event('change', { bubbles: true }));
      const progSel = form.querySelector('.grant-program');
      const pOpt = [...progSel.options].find(o => o.textContent.includes('Ingeniería de Sistemas'));
      progSel.value = pOpt.value;
      progSel.dispatchEvent(new Event('change', { bubbles: true }));
      const repSel = form.querySelector('.grant-report');
      const rOpt = [...repSel.options].find(o => o.value);
      repSel.value = rOpt.value;
      repSel.dispatchEvent(new Event('change', { bubbles: true }));
      const secSel = form.querySelector('.grant-section');
      const f1Opt = [...secSel.options].find(o => o.textContent.includes('Factor 1'));
      if (!f1Opt) throw new Error('No se encontró Factor 1 en selector legible de sección');
      secSel.value = f1Opt.value;
      form.requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`document.getElementById('admin-users-list').innerText.includes('autor.ing@gmail.com')`),
      'autor.ing@gmail.com listado en Administración');

    // Invitar usuario de prueba para editar, desactivar y reactivar
    await page.eval(`
      const form = document.getElementById('admin-invite-form');
      form.elements.email.value = 'prueba.toggle@gmail.com';
      form.elements.fullName.value = 'Usuario Prueba';
      form.elements.areaId.value = 'PLA';
      const roleSel = form.querySelector('.grant-role');
      roleSel.value = 'consultor';
      roleSel.dispatchEvent(new Event('change', { bubbles: true }));
      const progSel = form.querySelector('.grant-program');
      const pOpt = [...progSel.options].find(o => o.textContent.includes('Ingeniería de Sistemas'));
      progSel.value = pOpt.value;
      progSel.dispatchEvent(new Event('change', { bubbles: true }));
      form.requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`document.getElementById('admin-users-list').innerText.includes('prueba.toggle@gmail.com')`),
      'prueba.toggle@gmail.com listado');

    // Buscar/filtrar, editar y suspender/reactivar (Nota: primero hacemos autoBind rápido o toggle tras bind?
    // Verificamos edición de usuario pending y también activación/suspensión sobre usuario bound autor.bie@gmail.com!)
    await page.eval(`
      const q = document.getElementById('admin-users-search');
      q.value = 'prueba.toggle';
      q.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    `);
    await waitFor(() => page.eval(`
      const txt = document.getElementById('admin-users-list').innerText;
      return txt.includes('prueba.toggle@gmail.com') && !txt.includes('autor.ing@gmail.com');
    `), 'búsqueda filtró prueba.toggle@gmail.com');

    // Editar usuario prueba.toggle@gmail.com
    await page.eval(`
      const editBtn = document.querySelector('[data-user-email="prueba.toggle@gmail.com"] .btn-edit-user');
      editBtn.click();
      return true;
    `);
    await waitFor(() => page.eval(`Boolean(document.getElementById('admin-edit-form') && !document.getElementById('admin-edit-panel').hidden)`),
      'formulario de edición de usuario');
    await page.eval(`
      const ef = document.getElementById('admin-edit-form');
      ef.elements.fullName.value = 'Usuario Prueba Editado';
      ef.requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`document.getElementById('admin-users-list').innerText.includes('Usuario Prueba Editado')`),
      'nombre editado visible en listado');

    // Limpiar búsqueda y probar desactivar / reactivar sobre usuario activo (autor.bie@gmail.com)
    await page.eval(`
      const q = document.getElementById('admin-users-search');
      q.value = 'autor.bie';
      q.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    `);
    await waitFor(() => page.eval(`Boolean(document.querySelector('[data-user-email="autor.bie@gmail.com"] .btn-toggle-suspend'))`),
      'botón desactivar en usuario activo');
    await page.eval(`document.querySelector('[data-user-email="autor.bie@gmail.com"] .btn-toggle-suspend').click(); return true;`);
    await waitFor(() => page.eval(`Boolean(document.getElementById('confirm-dialog')?.open)`), 'confirmar desactivación');
    await page.eval(`document.getElementById('confirm-dialog-accept').click(); return true;`);
    await waitFor(() => page.eval(`Boolean(document.querySelector('[data-user-email="autor.bie@gmail.com"] .btn-toggle-restore'))`),
      'usuario pasó a suspendido y muestra Reactivar');
    await page.eval(`document.querySelector('[data-user-email="autor.bie@gmail.com"] .btn-toggle-restore').click(); return true;`);
    await waitFor(() => page.eval(`Boolean(document.querySelector('[data-user-email="autor.bie@gmail.com"] .btn-toggle-suspend'))`),
      'usuario reactivado');

    // Limpiar búsqueda y consultar auditoría legible
    await page.eval(`
      const q = document.getElementById('admin-users-search');
      q.value = '';
      q.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('admin-audit-btn').click();
      return true;
    `);
    await waitFor(() => page.eval(`document.getElementById('admin-audit-list').innerText.includes('autor.ing@gmail.com')`),
      'auditoría muestra invitación');
    const auditText = await page.eval(`return document.getElementById('admin-audit-list').innerText;`);
    assert.doesNotMatch(auditText, /sub-|journalActorKey|@actors\.siac\.invalid|prog-[a-f0-9]{24}/);

    // 5. Matriz institucional: 12 factores / 61 aspectos / 10 recomendaciones, filtro y asignación con fecha límite
    await page.eval(`document.querySelector('[data-tab="matrix"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-matrix').hidden`), 'pestaña Matriz institucional');

    const matrixStats = await page.eval(`return document.getElementById('matrix-summary-counts').innerText;`);
    assert.match(matrixStats, /12\s*factores/i);
    assert.match(matrixStats, /61\s*aspectos/i);
    assert.match(matrixStats, /10\s*recomendaciones/i);

    await page.eval(`
      const mf = document.getElementById('matrix-filter-factor');
      mf.value = 'F1';
      mf.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    `);
    await waitFor(() => page.eval(`document.querySelectorAll('#matrix-aspects-body tr').length === 5`),
      '5 aspectos filtrados de Factor 1');
    await page.eval(`
      const ma = document.getElementById('matrix-filter-area');
      ma.value = 'D ING';
      ma.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    `);
    await waitFor(() => page.eval(`document.querySelectorAll('#matrix-aspects-body tr').length === 4`),
      '4 aspectos filtrados de Factor 1 para área D ING');
    const recCount = await page.eval(`document.querySelectorAll('#matrix-recommendations-body tr').length`);
    assert.equal(recCount, 10, 'Deben mostrarse las 10 recomendaciones institucionales');

    // Asignar Factor 1 / ASP-01 a autor.ing@gmail.com con fecha límite 2027-03-31
    await page.eval(`
      const af = document.getElementById('matrix-assign-form');
      af.elements.factorCode.value = 'F1';
      af.elements.factorCode.dispatchEvent(new Event('change', { bubbles: true }));
      af.elements.areaId.value = 'D ING';
      const userSel = af.elements.assigneeId;
      const uOpt = [...userSel.options].find(o => o.textContent.includes('Andrés Ramírez'));
      if (!uOpt) throw new Error('autor.ing no encontrado en selector de responsables de Matriz');
      userSel.value = uOpt.value;
      const aspChk = af.querySelector('input[name="aspectIds"][value="ASP-01"]');
      if (aspChk) aspChk.checked = true;
      af.elements.dueDate.value = '2027-03-31';
      af.requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`document.getElementById('status').innerText.includes('Asignación')`),
      'confirmación de asignación desde Matriz');

    // 6. Flujo personalizado del autor (autor.ing@gmail.com) -> autoBind en primer ingreso
    await logout();
    await loginViaGoogle('autor.ing@gmail.com');

    // Administración debe estar oculta para autor
    const authorTabs = await page.eval(`({
      adminHidden: document.querySelector('[data-tab="admin"]').hidden,
      tasksText: document.getElementById('my-tasks-list').innerText,
    })`);
    assert.equal(authorTabs.adminHidden, true, 'La pestaña Administración debe ocultarse para autores');
    assert.match(authorTabs.tasksText, /Factor 1/);
    assert.doesNotMatch(authorTabs.tasksText, /Bienestar Institucional/, 'El autor no debe ver tareas asignadas a otras áreas');

    // Abrir pendiente en .work-grid
    await page.eval(`document.querySelector('#my-tasks-list .btn-open-task').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-reports').hidden && !document.getElementById('section-detail').hidden`),
      'editor .work-grid abierto desde pendiente');

    // Editar contenido y probar dirty() al intentar cambiar de sección sin guardar
    browser.setNextDialogAccept(false);
    await page.eval(`
      const ta = document.getElementById('content');
      ta.value = 'Texto preliminar de Ingeniería de Sistemas sin guardar.';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      const otherBtn = [...document.querySelectorAll('#sections button')].find(b => b.getAttribute('aria-current') !== 'true');
      if (!otherBtn) throw new Error('No hay otra sección en .section-list para probar dirty()');
      otherBtn.click();
      return true;
    `);
    await waitFor(() => browser.dialogs.length >= 1, 'diálogo dirty() al cambiar de sección sin guardar');
    const afterDirtyCancel = await page.eval(`({
      sectionTitle: document.getElementById('section-title').textContent,
      contentValue: document.getElementById('content').value,
      statusText: document.getElementById('status').innerText,
    })`);
    assert.match(afterDirtyCancel.sectionTitle, /Factor 1/);
    assert.equal(afterDirtyCancel.contentValue, 'Texto preliminar de Ingeniería de Sistemas sin guardar.');

    // Guardar contenido y enviar a revisión
    await page.eval(`
      const ta = document.getElementById('content');
      ta.value = 'El PEP de Ingeniería de Sistemas se articula con la misión institucional UCC 2026.';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('content-form').requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`document.getElementById('status').innerText.includes('Contenido guardado')`),
      'contenido guardado');

    await page.eval(`document.getElementById('btn-send-review').click(); return true;`);
    await waitFor(() => page.eval(`Boolean(document.getElementById('confirm-dialog')?.open)`), 'confirmar envío a revisión');
    await page.eval(`document.getElementById('confirm-dialog-accept').click(); return true;`);
    await waitFor(() => page.eval(`document.getElementById('assignment-state').innerText.includes('En revisión')`),
      'sección en estado En revisión');
    const lockedInReview = await page.eval(`({
      readOnly: document.getElementById('content').readOnly,
      saveHidden: document.getElementById('save-content').hidden,
      editNote: document.getElementById('edit-note').innerText,
    })`);
    assert.equal(lockedInReview.readOnly, true, 'El editor debe ser solo lectura en estado en_revision');
    assert.equal(lockedInReview.saveHidden, true, 'El botón guardar debe ocultarse en estado en_revision');
    assert.match(lockedInReview.editNote, /En revisión — edición bloqueada/);
    const authorSelfApproveHidden = await page.eval(`Boolean(!document.getElementById('editor-review-box') || document.getElementById('editor-review-box').hidden)`);
    assert.equal(authorSelfApproveHidden, true, 'El autor no puede aprobar su propio envío');

    // Verificar en Mi espacio que el envío propio no aparece en cola de revisión del autor
    await page.eval(`document.querySelector('[data-tab="workspace"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-workspace').hidden`), 'regreso a Mi espacio del autor');
    const authorQueueVisible = await page.eval(`!document.getElementById('review-queue-section').hidden`);
    assert.equal(authorQueueVisible, false, 'El autor no debe ver cola de aprobación sobre su envío');

    // Revisor (revisor.ing@gmail.com): verificar separación de funciones, devolver con observación y luego aprobar tras reenvío
    await logout();
    await loginViaGoogle('revisor.ing@gmail.com');

    await waitFor(() => page.eval(`document.getElementById('review-queue-list').innerText.includes('Factor 1')`),
      'Factor 1 en cola de revisión del revisor');

    // Verificar aviso explícito de separación de funciones (ningún participante puede aprobar envíos propios)
    const dutiesNote = await page.eval(`document.getElementById('review-duties-note').innerText`);
    assert.match(dutiesNote, /ningún participante puede aprobar o devolver sus propios envíos/i);

    // Devolver con observación obligatoria (Requiere ajustes)
    await page.eval(`
      const card = [...document.querySelectorAll('#review-queue-list .review-item')].find(el => el.innerText.includes('Factor 1'));
      card.querySelector('textarea').value = 'Ampliar indicadores de resultados de aprendizaje.';
      card.querySelector('.btn-return-review').click();
      return true;
    `);
    await waitFor(() => page.eval(`Boolean(document.getElementById('confirm-dialog')?.open)`), 'confirmar devolución');
    await page.eval(`document.getElementById('confirm-dialog-accept').click(); return true;`);
    await waitFor(() => page.eval(`document.getElementById('status').innerText.includes('Requiere ajustes')`),
      'devolución registrada como Requiere ajustes');

    // Autor reenvía tras ajustes
    await logout();
    await loginViaGoogle('autor.ing@gmail.com');
    await waitFor(() => page.eval(`
      const t = document.getElementById('my-tasks-list').innerText;
      return t.includes('Requiere ajustes') && t.includes('Ampliar indicadores de resultados de aprendizaje.');
    `), 'autor ve Requiere ajustes y observación');

    await page.eval(`document.querySelector('#my-tasks-list .btn-open-task').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('section-detail').hidden`), 'sección reabierta por autor');
    await page.eval(`
      const ta = document.getElementById('content');
      ta.value = 'El PEP de Ingeniería de Sistemas incorpora indicadores de resultados de aprendizaje 2024-2026.';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('content-form').requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`document.getElementById('status').innerText.includes('Contenido guardado')`),
      'contenido corregido guardado');
    await page.eval(`document.getElementById('btn-send-review').click(); return true;`);
    await waitFor(() => page.eval(`Boolean(document.getElementById('confirm-dialog')?.open)`), 'confirmar reenvío a revisión');
    await page.eval(`document.getElementById('confirm-dialog-accept').click(); return true;`);
    await waitFor(() => page.eval(`document.getElementById('assignment-state').innerText.includes('En revisión')`),
      'sección reenviada a revisión');

    // Revisor aprueba (Aprobado) y confirma actualización en tablero e historial
    await logout();
    await loginViaGoogle('revisor.ing@gmail.com');
    await waitFor(() => page.eval(`document.getElementById('review-queue-list').innerText.includes('Factor 1')`),
      'Factor 1 reaparece en cola de revisión');
    await page.eval(`
      const card = [...document.querySelectorAll('#review-queue-list .review-item')].find(el => el.innerText.includes('Factor 1'));
      card.querySelector('textarea').value = 'Aprobado conforme al Acuerdo 01.';
      card.querySelector('.btn-approve-review').click();
      return true;
    `);
    await waitFor(() => page.eval(`Boolean(document.getElementById('confirm-dialog')?.open)`), 'confirmar aprobación');
    await page.eval(`document.getElementById('confirm-dialog-accept').click(); return true;`);
    await waitFor(() => page.eval(`
      document.getElementById('status').innerText.includes('Aprobado') &&
      !document.getElementById('review-queue-list').innerText.includes('Factor 1') &&
      document.getElementById('workspace-programs-host').innerText.includes('Ingeniería de Sistemas')
    `), 'decisión Aprobado registrada, cola limpiada y programa visible para revisor');

    // MEDIO #3 (Aprobada — solo lectura): Autor abre sección aprobada y confirma bloqueo de edición
    await logout();
    await loginViaGoogle('autor.ing@gmail.com');
    await waitFor(() => page.eval(`
      document.getElementById('my-tasks-list').innerText.includes('Aprobado') &&
      document.getElementById('workspace-history').innerText.includes('Aprobado')
    `), 'autor ve estado Aprobado en tareas e historial');
    await page.eval(`document.querySelector('#my-tasks-list .btn-open-task').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('section-detail').hidden`), 'sección aprobada abierta por autor');
    const lockedApproved = await page.eval(`({
      readOnly: document.getElementById('content').readOnly,
      saveHidden: document.getElementById('save-content').hidden,
      editNote: document.getElementById('edit-note').innerText,
    })`);
    assert.equal(lockedApproved.readOnly, true, 'El editor debe ser solo lectura en estado aprobado');
    assert.equal(lockedApproved.saveHidden, true, 'El botón guardar debe ocultarse en estado aprobado');
    assert.match(lockedApproved.editNote, /Aprobada — solo lectura/);

    // MEDIO #4: Coordinadora no-admin ve selector #matrix-assign-user poblado desde assignableUsers y tablero actualizado con Aprobado
    await logout();
    await loginViaGoogle('coord.noadmin@gmail.com');
    await waitFor(() => page.eval(`
      document.getElementById('workspace-summary').innerText.includes('Aprobado') &&
      document.getElementById('workspace-history').innerText.includes('Aprobado')
    `), 'tablero e historial de coordinación actualizados con Aprobado');
    await page.eval(`document.querySelector('[data-tab="matrix"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-matrix').hidden && !document.getElementById('matrix-assign-panel').hidden`),
      'panel de asignación en Matriz visible para coordinación no-admin');
    const coordUserOptions = await page.eval(`
      [...document.getElementById('matrix-assign-user').options].map(o => o.textContent)
    `);
    assert.ok(coordUserOptions.some(txt => txt.includes('Andrés Ramírez')),
      `Coordinación no-admin debe ver responsables en #matrix-assign-user: ${JSON.stringify(coordUserOptions)}`);
  } finally {
    if (browser) await browser.close();
    await srv.close();
  }
});

test('Contrato UI SIAC 4.3: runAction, notificaciones, gobierno, transferencia y paneles avanzados presentes', () => {
  const indexSrc = readFileSync(INDEX43_FILE, 'utf8');
  const clientSrc = readFileSync(CLIENT43_FILE, 'utf8');

  for (const id of [
    'nav-workspace',
    'nav-reports',
    'nav-matrix',
    'nav-admin',
    'notify-bell',
    'notify-badge',
    'notify-drawer',
    'notify-mark-all-btn',
    'toast-region',
    'confirm-dialog',
    'confirm-dialog-reason',
    'ws-quick-actions',
    'ws-filter-level',
    'ws-filter-faculty',
    'ws-filter-program',
    'ws-filter-area',
    'ws-filter-responsible',
    'ws-filter-status',
    'overdue-tasks-list',
    'upcoming-tasks-list',
    'factor-progress-host',
    'matrix-assign-priority',
    'matrix-assign-supports',
    'admin-governance-panel',
    'admin-subtab-users',
    'admin-subtab-programs',
    'admin-subtab-model',
    'admin-subtab-approvals',
    'admin-subtab-history',
    'admin-users-panel',
    'admin-programs-panel',
    'admin-model-panel',
    'admin-approvals-panel',
    'admin-history-panel',
    'admin-model-pending-badge',
    'admin-approvals-pending-badge',
    'admin-programs-search',
    'admin-programs-filter-level',
    'admin-programs-filter-faculty',
    'admin-programs-filter-status',
    'admin-programs-table-host',
    'btn-program-request-new',
    'program-request-modal',
    'program-request-panel',
    'approvals-config-panel',
    'approvers-candidates-host',
    'btn-save-approvers',
    'approvals-pending-list',
    'approvals-history-list',
    'admin-history-table-host',
    'btn-model-refresh',
    'btn-model-propagate-drafts',
    'model-reconciliation-panel',
    'model-macro-select',
    'model-macro-factor',
    'model-macro-parent',
    'model-macro-aspects-list',
    'model-macro-edit-form',
    'model-macro-create-form',
    'model-matrix-factor',
    'model-matrix-characteristic',
    'model-matrix-aspects-list',
    'model-matrix-edit-form',
    'model-matrix-create-form',
    'model-history-list',
    'program-level',
    'program-faculty',
    'program-snies',
    'program-dup-alert',
    'program-similar-confirm-box',
    'program-similar-confirm',
    'program-similar-justification',
    'program-request-reason',
    'report-create-level',
    'report-create-faculty',
    'create-program',
    'report-macro',
    'report-macro-empty',
    'reports-show-archived-toggle',
    'reports-empty-state',
    'btn-archive-report',
    'workspace-programs-section',
    'workspace-programs-host',
    'workspace-status-guide',
    'status-help-box',
    'status-help-popover',
  ]) {
    assert.ok(indexSrc.includes(`id="${id}"`) || indexSrc.includes(id), `Siac43Index.html debe definir #${id}`);
  }

  const reportsStart = indexSrc.indexOf('id="tab-reports"');
  const matrixStart = indexSrc.indexOf('id="tab-matrix"');
  assert.ok(reportsStart > 0 && matrixStart > reportsStart, 'Deben existir #tab-reports y #tab-matrix');
  const reportsSlice = indexSrc.slice(reportsStart, matrixStart);
  assert.equal(reportsSlice.includes('id="create-program-panel"'), false, '#tab-reports NO debe contener #create-program-panel');
  assert.equal(reportsSlice.includes('id="program-form"'), false, '#tab-reports NO debe contener #program-form');

  assert.match(indexSrc, /id="workspace"[^>]*>\s*<h2[^>]*>[^<]+<\/h2>\s*<nav[^>]*role="tablist"/);
  assert.match(indexSrc, /\.status-badge\s*\{[^}]*white-space:\s*nowrap/);

  for (const symbol of [
    'function runAction(',
    'evidenceOperationStatus',
    'siac43NotifyAck',
    'siac43NotifyMarkAll',
    'siac43OwnerTransferPropose',
    'siac43OwnerTransferAccept',
    'siac43OwnerTransferCancel',
    'siac42ChartInsert',
    'siac43ModelGet',
    'siac43ModelMutate',
    'siac43ModelPropagateDrafts',
    'siac43ModelReconcile',
    'siac43CheckProgramName',
    'siac43ProgramApproversSet',
    'siac43ProgramRequestCreate',
    'siac43ProgramRequestDecide',
    'siac43ProgramRequestResubmit',
    'siac43ReportArchive',
    'includeBundle: true',
    'institutionalPrograms',
    'syncPrograms',
    'status-help-btn',
    'model_updated',
    'Superadministrador',
    'Gestor de Planeación',
  ]) {
    assert.ok(clientSrc.includes(symbol), `Siac43Client.html debe implementar ${symbol}`);
  }
  assert.equal(clientSrc.includes('siac43CreateProgram'), false, 'Siac43Client.html no debe invocar creación unilateral siac43CreateProgram');
  assert.equal(clientSrc.includes('No se pudo completar la operación'), false, 'Siac43Client.html no debe usar el mensaje genérico antiguo');
});

test('Chromium E2E SIAC 4.3 Task 3: Fundador, Gobierno/Transferencia 2 pasos, runAction, Notificaciones, Paneles avanzados y Revocación', chromiumGate, async () => {
  const { startServer } = require(DEV43_SCRIPT);
  const srv = await startServer({ port: 0, seedAutorIng: true });
  let browser = null;
  let page = null;

  async function loginViaGoogle(email) {
    browser.clearPopupQueue();
    await waitFor(() => page.eval(`Boolean(document.getElementById('google-signin-btn')) && !document.getElementById('entry').hidden`),
      `botón Continuar con Google visible para ${email}`);
    await page.eval(`document.getElementById('google-signin-btn').click(); return true;`);
    await browser.waitPopupAndSelect(email);
    await waitFor(() => page.eval(`!document.getElementById('workspace').hidden && Boolean(document.body.dataset.siacReady === '1')`),
      `espacio de trabajo listo para ${email}`);
  }

  async function logout() {
    await page.eval(`document.getElementById('logout-btn').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('entry').hidden && document.getElementById('workspace').hidden`),
      'regreso a pantalla de ingreso');
  }

  try {
    assert.equal(typeof srv.setFault, 'function', 'dev-siac43 debe exponer setFault para pruebas locales');
    assert.equal(typeof srv.getRpcLog, 'function', 'dev-siac43 debe exponer getRpcLog para pruebas locales');
    browser = await launchChromium();
    page = browser.page;
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1366, height: 850, deviceScaleFactor: 1, mobile: false,
    });
    await page.send('Page.navigate', { url: srv.url });
    await waitFor(() => page.eval(`Boolean(document.getElementById('google-signin-btn'))`), 'pantalla de ingreso');

    // 1. Primer ingreso directo de siac44fundadordemo@gmail.com como Superadministrador (owner_admin)
    await loginViaGoogle('siac44fundadordemo@gmail.com');
    const founderMeta = await page.eval(`document.getElementById('session-meta').innerText`);
    assert.match(founderMeta, /Superadministrador/);

    // Verificar en Administración -> Usuarios que Planeación Demo sigue conservada como Gestor de Planeación y gobierno visible
    await page.eval(`document.querySelector('[data-tab="admin"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-admin').hidden`), 'pestaña Administración');

    const govCheck = await page.eval(`({
      planeacionDemoText: document.querySelector('[data-user-email="siac44.planeacion.demo@gmail.com"]')?.innerText || '',
      founderButtons: [...document.querySelectorAll('[data-user-email="siac44fundadordemo@gmail.com"] button')].map(b => b.textContent.trim()),
      govPanelText: document.getElementById('admin-governance-panel')?.innerText || '',
      hasTransferForm: Boolean(document.getElementById('owner-transfer-propose-form') && !document.getElementById('owner-transfer-propose-form').hidden),
    })`);
    assert.match(govCheck.planeacionDemoText, /Activo/);
    assert.match(govCheck.planeacionDemoText, /Gestor de Planeación/);
    assert.equal(govCheck.founderButtons.some(t => /Desactivar|Revocar/i.test(t)), false,
      'owner_admin no puede ser suspendido ni revocado');
    assert.match(govCheck.govPanelText, /Google Cloud.*Apps Script.*Google Sheets.*Google Drive|Google Cloud/i);
    assert.equal(govCheck.hasTransferForm, true, 'owner_admin debe ver formulario de propuesta de transferencia');

    // Delegar admin a nuevo usuario desde owner_admin y verificar rol legible
    await page.eval(`
      const form = document.getElementById('admin-invite-form');
      form.elements.email.value = 'admin.delegado@gmail.com';
      form.elements.fullName.value = 'Delegado Institucional';
      form.elements.areaId.value = 'PLA';
      const roleSel = form.querySelector('.grant-role');
      roleSel.value = 'gestor_planeacion';
      roleSel.dispatchEvent(new Event('change', { bubbles: true }));
      form.requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`document.getElementById('admin-users-list').innerText.includes('admin.delegado@gmail.com')`),
      'owner_admin delega rol admin');

    // Invitar usuario de apoyo para probar Matriz (Líder + Apoyo + Prioridad) y revocación de sesión
    await page.eval(`
      const form = document.getElementById('admin-invite-form');
      form.elements.email.value = 'apoyo.ing@gmail.com';
      form.elements.fullName.value = 'Sofía Apoyo';
      form.elements.areaId.value = 'D ING';
      const roleSel = form.querySelector('.grant-role');
      roleSel.value = 'autor';
      roleSel.dispatchEvent(new Event('change', { bubbles: true }));
      const progSel = form.querySelector('.grant-program');
      const pOpt = [...progSel.options].find(o => o.textContent.includes('Ingeniería de Sistemas'));
      progSel.value = pOpt.value;
      progSel.dispatchEvent(new Event('change', { bubbles: true }));
      const repSel = form.querySelector('.grant-report');
      const rOpt = [...repSel.options].find(o => o.value);
      repSel.value = rOpt.value;
      repSel.dispatchEvent(new Event('change', { bubbles: true }));
      const secSel = form.querySelector('.grant-section');
      const f1Opt = [...secSel.options].find(o => o.textContent.includes('Factor 1'));
      secSel.value = f1Opt.value;
      form.requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`document.getElementById('admin-users-list').innerText.includes('apoyo.ing@gmail.com')`),
      'apoyo.ing@gmail.com invitado');

    // Modal de confirmación (pendiente_confirmacion -> cancelar -> cancelada sin llamada RPC)
    srv.resetRpcLog();
    await page.eval(`
      const q = document.getElementById('admin-users-search');
      q.value = 'admin.delegado';
      q.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    `);
    await waitFor(() => page.eval(`Boolean(document.querySelector('[data-user-email="admin.delegado@gmail.com"] .btn-toggle-revoke'))`),
      'botón Revocar en admin.delegado');
    await page.eval(`document.querySelector('[data-user-email="admin.delegado@gmail.com"] .btn-toggle-revoke').click(); return true;`);
    await waitFor(() => page.eval(`Boolean(document.getElementById('confirm-dialog')?.open)`),
      'modal de confirmación abierto al revocar usuario');
    await page.eval(`document.getElementById('confirm-dialog-cancel').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('confirm-dialog')?.open`),
      'modal de confirmación cerrado al cancelar');
    const toggleCallsAfterCancel = srv.getRpcLog().filter(c => c.action === 'siac43UserToggle');
    assert.equal(toggleCallsAfterCancel.length, 0, 'Cancelar confirmación debe pasar a cancelada sin llamar RPC');
    assert.ok(await page.eval(`document.getElementById('admin-users-list').innerText.includes('admin.delegado@gmail.com')`),
      'Usuario se conserva sin cambios tras cancelar revocación');

    // 2. Bloqueo de acciones exclusivas para admin no-owner_admin (Planeación Demo antes de transferencia)
    await logout();
    await loginViaGoogle('siac44.planeacion.demo@gmail.com');
    await page.eval(`document.querySelector('[data-tab="admin"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-admin').hidden`), 'Administración como admin no-owner');
    const nonOwnerRestrictions = await page.eval(`({
      canSelectAdminInInvite: [...document.querySelector('#admin-invite-form .grant-role').options].some(o => o.value === 'gestor_planeacion' && !o.disabled),
      founderEditBtns: document.querySelectorAll('[data-user-email="siac44fundadordemo@gmail.com"] button').length,
      otherAdminBtns: document.querySelectorAll('[data-user-email="planeacion.ucc@gmail.com"] button').length,
      proposeFormVisible: Boolean(document.getElementById('owner-transfer-propose-form') && !document.getElementById('owner-transfer-propose-form').hidden),
    })`);
    assert.equal(nonOwnerRestrictions.canSelectAdminInInvite, false, 'admin no-owner no puede otorgar rol admin');
    assert.equal(nonOwnerRestrictions.founderEditBtns, 0, 'admin no-owner no puede editar/suspender/revocar a owner_admin');
    assert.equal(nonOwnerRestrictions.otherAdminBtns, 0, 'admin no-owner no puede gestionar otros admins');
    assert.equal(nonOwnerRestrictions.proposeFormVisible, false, 'admin no-owner no puede proponer transferencia');

    // 3. Asignación avanzada en Matriz (Líder + Apoyo + Prioridad) con doble clic bloqueado y Toast
    await logout();
    await loginViaGoogle('siac44fundadordemo@gmail.com');
    await page.eval(`document.querySelector('[data-tab="matrix"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-matrix').hidden && !document.getElementById('matrix-assign-panel').hidden`),
      'Matriz institucional visible');

    // Configurar RPC lento para verificar bloqueo de doble clic (disabled + aria-busy)
    srv.resetRpcLog();
    srv.setFault({ action: 'siac43AssignMatrix', delayMs: 450, once: true });

    await page.eval(`
      const af = document.getElementById('matrix-assign-form');
      af.elements.factorCode.value = 'F1';
      af.elements.factorCode.dispatchEvent(new Event('change', { bubbles: true }));
      af.elements.areaId.value = 'D ING';
      af.elements.priority.value = 'alta';
      const userSel = af.elements.assigneeId;
      const leaderOpt = [...userSel.options].find(o => o.textContent.includes('Andrés Ramírez'));
      userSel.value = leaderOpt.value;
      userSel.dispatchEvent(new Event('change', { bubbles: true }));
      const supChk = [...af.querySelectorAll('#matrix-assign-supports input[type="checkbox"]')].find(c =>
        c.parentElement.textContent.includes('Sofía Apoyo'));
      if (!supChk) throw new Error('No se encontró Sofía Apoyo en #matrix-assign-supports');
      supChk.checked = true;
      const aspChk = af.querySelector('input[name="aspectIds"][value="ASP-01"]');
      if (aspChk) aspChk.checked = true;
      af.elements.dueDate.value = '2026-11-27';
      const submitBtn = af.querySelector('button[type="submit"]');
      submitBtn.click();
      submitBtn.click();
      return true;
    `);

    const duringFlight = await page.eval(`
      const btn = document.querySelector('#matrix-assign-form button[type="submit"]');
      return { disabled: btn.disabled, ariaBusy: btn.getAttribute('aria-busy') };
    `);
    assert.equal(duringFlight.disabled, true, 'Botón debe quedar disabled durante vuelo RPC');
    assert.equal(duringFlight.ariaBusy, 'true', 'Botón debe tener aria-busy="true" durante vuelo RPC');

    await waitFor(() => page.eval(`document.getElementById('toast-region').innerText.includes('Andrés Ramírez')`),
      'toast accesible tras asignación con líder, apoyo y prioridad');
    const toastMsg = await page.eval(`document.getElementById('toast-region').innerText`);
    assert.match(toastMsg, /Andrés Ramírez/);
    assert.match(toastMsg, /Ingeniería de Sistemas/);
    assert.match(toastMsg, /2026-11-27/);
    const assignCalls = srv.getRpcLog().filter(c => c.action === 'siac43AssignMatrix');
    assert.equal(assignCalls.length, 1, 'Doble clic rápido solo debe enviar 1 RPC siac43AssignMatrix');

    // Asignar también Factor 2 (F2) con fecha vencida (2026-11-20) a Andrés Ramírez para probar alertas Atrasadas
    await page.eval(`
      const af = document.getElementById('matrix-assign-form');
      af.elements.factorCode.value = 'F2';
      af.elements.factorCode.dispatchEvent(new Event('change', { bubbles: true }));
      af.elements.areaId.value = 'PLA';
      af.elements.priority.value = 'alta';
      const userSel = af.elements.assigneeId;
      const leaderOpt = [...userSel.options].find(o => o.textContent.includes('Andrés Ramírez'));
      userSel.value = leaderOpt.value;
      userSel.dispatchEvent(new Event('change', { bubbles: true }));
      af.elements.dueDate.value = '2026-11-20';
      af.requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`document.getElementById('toast-region').innerText.includes('2026-11-20')`),
      'asignación vencida registrada para pruebas de alertas');

    // Verificar % de avance por programa y por Factor en Mi espacio del administrador
    await page.eval(`document.querySelector('[data-tab="workspace"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-workspace').hidden`), 'Mi espacio con avance');
    const adminProgress = await page.eval(`({
      summaryText: document.getElementById('workspace-summary').innerText,
      factorText: document.getElementById('factor-progress-host').innerText,
      overdueText: document.getElementById('overdue-tasks-list').innerText,
      upcomingText: document.getElementById('upcoming-tasks-list').innerText,
    })`);
    assert.match(adminProgress.summaryText, /%/, 'Tabla de programas debe mostrar % de avance');
    assert.match(adminProgress.factorText, /Factor 1|%/, 'Panel por Factor debe mostrar % de avance');
    assert.match(adminProgress.overdueText, /2026-11-20/, 'Debe listar actividad atrasada');
    assert.match(adminProgress.upcomingText, /2026-11-27/, 'Debe listar actividad próxima a vencer');

    // 4. Autor: error recuperable (forceRpcError), filtros, cancelar confirmación, enviar a revisión y bloqueo de evidencias/Word/gráficas
    await logout();
    await loginViaGoogle('autor.ing@gmail.com');

    // Verificar filtros en Mi espacio (por estado/área/programa)
    const authorWorkspace = await page.eval(`({
      tasksText: document.getElementById('my-tasks-list').innerText,
      overdueText: document.getElementById('overdue-tasks-list').innerText,
      upcomingText: document.getElementById('upcoming-tasks-list').innerText,
    })`);
    assert.match(authorWorkspace.tasksText, /Sofía Apoyo/);
    assert.match(authorWorkspace.tasksText, /Alta/i);
    assert.match(authorWorkspace.overdueText, /2026-11-20/);
    assert.match(authorWorkspace.upcomingText, /2026-11-27/);

    await page.eval(`
      const stFilter = document.getElementById('ws-filter-status');
      stFilter.value = 'aprobado';
      stFilter.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    `);
    await waitFor(() => page.eval(`document.getElementById('my-tasks-list').innerText.includes('No hay actividades')`),
      'estado vacío informativo al filtrar por estado sin coincidencias');
    await page.eval(`document.getElementById('ws-filter-reset').click(); return true;`);
    await waitFor(() => page.eval(`document.getElementById('my-tasks-list').innerText.includes('Factor 1')`),
      'filtros restablecidos');

    // Abrir Factor 1 en editor y probar error recuperable en saveContent
    await page.eval(`
      const f1Card = [...document.querySelectorAll('#my-tasks-list .task-card')].find(c => c.innerText.includes('Factor 1'));
      f1Card.querySelector('.btn-open-task').click();
      return true;
    `);
    await waitFor(() => page.eval(`!document.getElementById('section-detail').hidden`), 'Factor 1 abierto');

    srv.setFault({ action: 'saveContent', code: 'UNREACHABLE', message: 'Error de red simulado', once: true });
    await page.eval(`
      const ta = document.getElementById('content');
      ta.value = 'Contenido conservado tras error de red simulado.';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('content-form').requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`!document.getElementById('error').hidden && !document.getElementById('error-actions').hidden`),
      'error recuperable visible');
    const afterFault = await page.eval(`({
      contentValue: document.getElementById('content').value,
      saveDisabled: document.getElementById('save-content').disabled,
      saveBusy: document.getElementById('save-content').getAttribute('aria-busy'),
      errorText: document.getElementById('error').innerText,
    })`);
    assert.equal(afterFault.contentValue, 'Contenido conservado tras error de red simulado.',
      'Debe conservar los datos digitados tras error RPC');
    assert.equal(afterFault.saveDisabled, false, 'Debe restaurar el botón tras error RPC');
    assert.equal(afterFault.saveBusy, null, 'Debe limpiar aria-busy tras error RPC');

    // Reintentar usando botón recuperable #error-retry-btn
    await page.eval(`document.getElementById('error-retry-btn').click(); return true;`);
    await waitFor(() => page.eval(`document.getElementById('toast-region').innerText.includes('guardado')`),
      'reintento exitoso tras error simulado');

    // Cancelar envío a revisión en modal -> cancelada sin RPC
    srv.resetRpcLog();
    await page.eval(`document.getElementById('btn-send-review').click(); return true;`);
    await waitFor(() => page.eval(`Boolean(document.getElementById('confirm-dialog')?.open)`),
      'modal de confirmación al enviar a revisión');
    await page.eval(`document.getElementById('confirm-dialog-cancel').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('confirm-dialog')?.open`), 'modal cerrado');
    assert.equal(srv.getRpcLog().filter(c => c.action === 'siac43SectionDecision').length, 0,
      'Cancelar envío a revisión no debe disparar RPC');

    // Confirmar envío a revisión y comprobar bloqueo visible de Evidencias / Word / Gráficas / Plazos
    await page.eval(`document.getElementById('btn-send-review').click(); return true;`);
    await waitFor(() => page.eval(`Boolean(document.getElementById('confirm-dialog')?.open)`), 'modal abierto');
    await page.eval(`document.getElementById('confirm-dialog-accept').click(); return true;`);
    await waitFor(() => page.eval(`document.getElementById('assignment-state').innerText.includes('En revisión')`),
      'sección en estado En revisión');

    const lockUi = await page.eval(`({
      evLockText: document.getElementById('evidence-lock-note')?.innerText || '',
      evForms: document.querySelectorAll('#section-evidence-body form').length,
      wcLockText: document.getElementById('word-charts-lock-note')?.innerText || '',
      wcForms: document.querySelectorAll('#section-word-charts-body form').length,
      dlLockText: document.getElementById('deadlines-lock-note')?.innerText || '',
      dlForms: document.querySelectorAll('#section-deadlines-body form').length,
    })`);
    assert.match(lockUi.evLockText, /Bloqueado para edición mientras la sección esté en revisión o aprobada\./i, 'Evidencias debe mostrar bloqueo visible en revisión');
    assert.equal(lockUi.evForms, 0, 'Evidencias no debe mostrar formularios editables en revisión');
    assert.match(lockUi.wcLockText, /Bloqueado para edición mientras la sección esté en revisión o aprobada\./i, 'Word y gráficas debe mostrar bloqueo visible en revisión');
    assert.equal(lockUi.wcForms, 0, 'Word y gráficas no debe mostrar formularios editables en revisión');
    assert.match(lockUi.dlLockText, /Bloqueado para edición mientras la sección esté en revisión o aprobada\./i, 'Plazos debe mostrar bloqueo visible en revisión');
    assert.equal(lockUi.dlForms, 0, 'Plazos no debe mostrar formulario de solicitud en revisión');

    // 5. Centro de notificaciones (#notify-bell + drawer + ack + marcar todas) y comentarios de revisión
    await logout();
    await loginViaGoogle('revisor.ing@gmail.com');

    await waitFor(() => page.eval(`!document.getElementById('notify-badge').hidden && Number(document.getElementById('notify-badge').textContent) >= 1`),
      'badge de notificaciones con no leídas para revisor');
    const initialUnread = await page.eval(`Number(document.getElementById('notify-badge').textContent)`);

    await page.eval(`document.getElementById('notify-bell').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('notify-drawer').hidden && document.getElementById('notify-list').innerText.includes('Factor 1')`),
      'drawer de notificaciones abierto con En revisión: Factor 1');

    // Clic en notificación no leída -> navega directo a la sección y decrementa contador (siac43NotifyAck)
    srv.resetRpcLog();
    await page.eval(`
      const item = [...document.querySelectorAll('#notify-list .notify-item')].find(el => el.dataset.read === 'false' && el.innerText.includes('Factor 1'));
      if (!item) throw new Error('No se encontró notificación no leída de Factor 1');
      item.querySelector('.notify-open-btn').click();
      return true;
    `);
    await waitFor(() => page.eval(`!document.getElementById('tab-workspace').hidden && !document.getElementById('review-queue-section').hidden && document.getElementById('review-queue-list').innerText.includes('Factor 1')`),
      'navegación directa desde notificación a cola de revisión');
    await waitFor(() => page.eval(`Number(document.getElementById('notify-badge').textContent || '0') < ${initialUnread}`),
      'contador de no leídas decrementado tras siac43NotifyAck');
    assert.ok(srv.getRpcLog().some(c => c.action === 'siac43NotifyAck'), 'Debe ejecutar siac43NotifyAck');

    // Devolver con comentario de revisión desde la cola de revisión
    await page.eval(`
      const card = [...document.querySelectorAll('#review-queue-list .review-item')].find(el => el.innerText.includes('Factor 1'));
      if (!card) throw new Error('No se encontró tarjeta de revisión para Factor 1');
      card.querySelector('textarea').value = 'Ampliar soporte estadístico del PEP.';
      card.querySelector('.btn-return-review').click();
      return true;
    `);
    await waitFor(() => page.eval(`Boolean(document.getElementById('confirm-dialog')?.open)`), 'confirmación de devolución');
    await page.eval(`document.getElementById('confirm-dialog-accept').click(); return true;`);
    await waitFor(() => page.eval(`document.getElementById('toast-region').innerText.includes('Requiere ajustes')`),
      'devolución confirmada con toast');

    // Autor ve notificación, navega directo al editor desde notificación y prueba «Marcar todas como leídas»
    await logout();
    await loginViaGoogle('autor.ing@gmail.com');
    await waitFor(() => page.eval(`!document.getElementById('notify-badge').hidden && Number(document.getElementById('notify-badge').textContent) >= 1`),
      'autor tiene notificaciones no leídas');
    assert.match(await page.eval(`document.getElementById('my-tasks-list').innerText`), /Ampliar soporte estadístico del PEP\./);
    await page.eval(`document.getElementById('notify-bell').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('notify-drawer').hidden && document.getElementById('notify-list').innerText.includes('Ajustes requeridos')`),
      'drawer abierto con notificación Ajustes requeridos');
    await page.eval(`
      const item = [...document.querySelectorAll('#notify-list .notify-item')].find(el => el.dataset.read === 'false' && el.innerText.includes('Ajustes requeridos'));
      if (!item) throw new Error('No se encontró notificación no leída de Ajustes requeridos');
      item.querySelector('.notify-open-btn').click();
      return true;
    `);
    await waitFor(() => page.eval(`!document.getElementById('tab-reports').hidden && !document.getElementById('section-detail').hidden`),
      'navegación directa desde notificación a la sección del informe');
    await page.eval(`document.getElementById('notify-bell').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('notify-drawer').hidden`), 'drawer abierto para marcar todas');
    await page.eval(`document.getElementById('notify-mark-all-btn').click(); return true;`);
    await waitFor(() => page.eval(`document.getElementById('notify-badge').hidden`),
      'badge oculto tras Marcar todas como leídas');

    // 6. Transferencia segura de administración principal en 2 pasos en UI (Fundador Demo -> Planeación Demo, keep_admin)
    await logout();
    await loginViaGoogle('siac44fundadordemo@gmail.com');
    await page.eval(`document.querySelector('[data-tab="admin"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('owner-transfer-propose-form').hidden`), 'panel de transferencia');

    await page.eval(`
      const sel = document.getElementById('transfer-target-user');
      const opt = [...sel.options].find(o => o.textContent.includes('siac44.planeacion.demo@gmail.com'));
      if (!opt) throw new Error('Planeación Demo no encontrada en selector de transferencia');
      sel.value = opt.value;
      document.getElementById('transfer-prior-mode').value = 'keep_admin';
      document.getElementById('owner-transfer-propose-form').requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`Boolean(document.getElementById('confirm-dialog')?.open)`), 'confirmación de propuesta');
    await page.eval(`document.getElementById('confirm-dialog-accept').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('owner-transfer-pending-box').hidden`),
      'propuesta de transferencia pendiente visible');

    // Planeación Demo ve notificación, abre panel y acepta transferencia
    await logout();
    await loginViaGoogle('siac44.planeacion.demo@gmail.com');
    await page.eval(`document.getElementById('notify-bell').click(); return true;`);
    await waitFor(() => page.eval(`document.getElementById('notify-list').innerText.includes('transferencia de administración principal')`),
      'Planeación Demo ve notificación de propuesta de transferencia');
    await page.eval(`
      const item = [...document.querySelectorAll('#notify-list .notify-item')].find(el =>
        el.innerText.includes('transferencia de administración principal'));
      item.querySelector('.notify-open-btn').click();
      return true;
    `);
    await waitFor(() => page.eval(`!document.getElementById('tab-admin').hidden && !document.getElementById('owner-transfer-pending-box').hidden`),
      'navegación a Administración -> Transferencia pendiente');
    await page.eval(`
      document.getElementById('transfer-accept-confirm').checked = true;
      document.getElementById('btn-transfer-accept').click();
      return true;
    `);
    await waitFor(() => page.eval(`Boolean(document.getElementById('confirm-dialog')?.open)`), 'confirmación de aceptación');
    await page.eval(`document.getElementById('confirm-dialog-accept').click(); return true;`);
    await waitFor(() => page.eval(`document.getElementById('session-meta').innerText.includes('Superadministrador')`),
      'Planeación Demo asume Superadministrador');
    const afterTransferDir = await page.eval(`document.querySelector('[data-user-email="siac44fundadordemo@gmail.com"]').innerText`);
    assert.match(afterTransferDir, /Gestor de Planeación/, 'Fundador conservado como Gestor de Planeación (keep_admin)');

    // Responsive 390x844 con paneles avanzados y notificaciones abiertas -> cero desbordamiento
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
    });
    await page.eval(`document.querySelector('[data-tab="workspace"]').click(); return true;`);
    await page.eval(`document.getElementById('notify-bell').click(); return true;`);
    const mobileTask3 = await page.eval(`({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    })`);
    assert.ok(mobileTask3.scrollWidth <= mobileTask3.innerWidth,
      `Desbordamiento horizontal en móvil Task 3: ${mobileTask3.scrollWidth} > ${mobileTask3.innerWidth}`);
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1366, height: 850, deviceScaleFactor: 1, mobile: false,
    });

    // 7. Revocación de sesión: usuario autenticado revocado pierde sesión limpiamente al interactuar
    await logout();
    await loginViaGoogle('apoyo.ing@gmail.com');
    const revoked = srv.revokeUserForTest('apoyo.ing@gmail.com');
    assert.equal(revoked, true);
    await page.eval(`document.getElementById('workspace-refresh-btn').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('entry').hidden && document.getElementById('workspace').hidden`),
      'sesión revocada cierra sesión limpiamente al interactuar');
    const cleanState = await page.eval(`({
      notifyHidden: document.getElementById('notify-bell').hidden,
      logoutHidden: document.getElementById('logout-btn').hidden,
      tasksHtml: document.getElementById('my-tasks-list').innerHTML,
    })`);
    assert.equal(cleanState.notifyHidden, true);
    assert.equal(cleanState.logoutHidden, true);
    assert.equal(cleanState.tasksHtml, '');
  } finally {
    if (browser) await browser.close();
    await srv.close();
  }
});

test('Chromium E2E SIAC 4.3 Modelo de evaluación: Macroestructura + Matriz 61+ administrables y persistentes', chromiumGate, async () => {
  const { startServer } = require(DEV43_SCRIPT);
  const srv = await startServer({ port: 0, seedAutorIng: true });
  let browser = null;
  let page = null;

  async function loginViaGoogle(email) {
    browser.clearPopupQueue();
    await waitFor(() => page.eval(`Boolean(document.getElementById('google-signin-btn')) && !document.getElementById('entry').hidden`),
      `botón Continuar con Google visible para ${email}`);
    await page.eval(`document.getElementById('google-signin-btn').click(); return true;`);
    await browser.waitPopupAndSelect(email);
    await waitFor(() => page.eval(`!document.getElementById('workspace').hidden && Boolean(document.body.dataset.siacReady === '1')`),
      `espacio de trabajo listo para ${email}`);
  }

  async function logout() {
    await page.eval(`document.getElementById('logout-btn').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('entry').hidden && document.getElementById('workspace').hidden`),
      'regreso a pantalla de ingreso');
  }

  async function openModelSubtab() {
    await page.eval(`document.querySelector('[data-tab="admin"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-admin').hidden`), 'pestaña Administración visible');
    await waitFor(() => page.eval(`Boolean(document.getElementById('admin-subtab-users')) && Boolean(document.getElementById('admin-subtab-model'))`),
      'sub-tabs de Administración presentes');
    await page.eval(`document.getElementById('admin-subtab-model').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('admin-model-panel').hidden && document.getElementById('admin-users-panel').hidden`),
      'panel Modelo de evaluación visible');
  }

  try {
    browser = await launchChromium();
    page = browser.page;
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1366, height: 850, deviceScaleFactor: 1, mobile: false,
    });
    await page.send('Page.navigate', { url: srv.url });
    await waitFor(() => page.eval(`Boolean(document.getElementById('google-signin-btn'))`), 'pantalla de ingreso');

    // 1. Verificar que un autor no ve la pestaña Administración
    await loginViaGoogle('autor.ing@gmail.com');
    const authorAdminHidden = await page.eval(`document.querySelector('[data-tab="admin"]').hidden`);
    assert.equal(authorAdminHidden, true, 'Usuario autor no debe ver pestaña Administración');
    await logout();

    // 2. Ingresar como owner_admin (siac44fundadordemo@gmail.com) y abrir Administración -> Modelo de evaluación
    await loginViaGoogle('siac44fundadordemo@gmail.com');
    await openModelSubtab();

    const adminBodyText = await page.eval(`document.body.innerText`);
    for (const banned of FORBIDDEN_UI_TEXT) {
      assert.equal(adminBodyText.includes(banned), false, `Texto prohibido en Modelo de evaluación: ${banned}`);
    }

    // Sub-vista A: Seleccionar alta-2025 -> Factor 1 (p868) -> Característica 1 (p871)
    await page.eval(`
      const mSel = document.getElementById('model-macro-select');
      mSel.value = 'alta-2025';
      mSel.dispatchEvent(new Event('change', { bubbles: true }));
      const fSel = document.getElementById('model-macro-factor');
      const fOpt = [...fSel.options].find(o => o.value === 'p868' || o.textContent.includes('2.2.1 Factor 1'));
      if (!fOpt) throw new Error('Factor 1 no encontrado en #model-macro-factor');
      fSel.value = fOpt.value;
      fSel.dispatchEvent(new Event('change', { bubbles: true }));
      const pSel = document.getElementById('model-macro-parent');
      const pOpt = [...pSel.options].find(o => o.value === 'p871' || o.textContent.includes('Característica 1'));
      if (!pOpt) throw new Error('Característica 1 no encontrada en #model-macro-parent');
      pSel.value = pOpt.value;
      pSel.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    `);
    await waitFor(() => page.eval(`document.getElementById('model-macro-aspects-list').innerText.includes('Aspecto 1')`),
      'Aspecto 1 visible en Característica 1 de alta-2025');

    // Editar "Aspecto 1" (p871-aspecto-1)
    await page.eval(`
      const card = document.querySelector('[data-macro-node-id="p871-aspecto-1"]');
      if (!card) throw new Error('Tarjeta de p871-aspecto-1 no encontrada');
      card.querySelector('.btn-macro-edit').click();
      return true;
    `);
    await waitFor(() => page.eval(`!document.getElementById('model-macro-edit-panel').hidden`), 'panel de edición de aspecto de macroestructura');
    await page.eval(`
      const form = document.getElementById('model-macro-edit-form');
      form.elements.title.value = 'Coherencia del PEP con el proyecto institucional';
      form.requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`
      document.getElementById('toast-region').innerText.includes('Aspecto actualizado correctamente.') &&
      document.getElementById('model-macro-aspects-list').innerText.includes('Coherencia del PEP con el proyecto institucional')
    `), 'nombre editado de Aspecto 1 visible con toast');

    // Agregar nuevo aspecto en esa misma característica
    await page.eval(`
      const form = document.getElementById('model-macro-create-form');
      form.elements.title.value = 'Articulación del PEP con resultados de aprendizaje';
      form.elements.guidance.value = 'Evidencia de trazabilidad curricular con resultados de aprendizaje.';
      form.requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`
      document.getElementById('toast-region').innerText.includes('Nuevo aspecto agregado a la característica seleccionada.') &&
      document.getElementById('model-macro-aspects-list').innerText.includes('Articulación del PEP con resultados de aprendizaje')
    `), 'nuevo aspecto agregado en Característica 1');

    // Intentar duplicado con diferente capitalización/tildes -> error claro sin duplicar
    await page.eval(`
      const form = document.getElementById('model-macro-create-form');
      form.elements.title.value = 'articulacion del pep con resultados de aprendizaje';
      form.requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`!document.getElementById('error').hidden && document.getElementById('error').innerText.includes('equivalente')`),
      'error claro ante aspecto duplicado');
    const countAfterDup = await page.eval(`document.querySelectorAll('#model-macro-aspects-list [data-macro-node-id]').length`);
    assert.equal(countAfterDup, 2, 'No debe duplicar el aspecto equivalente');

    // Cambiar el orden (subir el segundo aspecto al primer lugar)
    await page.eval(`
      const cards = [...document.querySelectorAll('#model-macro-aspects-list [data-macro-node-id]')];
      const secondCard = cards[1];
      secondCard.querySelector('.btn-macro-up').click();
      return true;
    `);
    await waitFor(() => page.eval(`
      const cards = [...document.querySelectorAll('#model-macro-aspects-list [data-macro-node-id]')];
      return cards.length === 2 && cards[0].innerText.includes('Articulación del PEP con resultados de aprendizaje');
    `), 'aspecto subido al primer lugar');

    // Desactivar temporalmente un aspecto con #confirm-dialog (primero cancelar -> sin RPC, luego confirmar)
    srv.resetRpcLog();
    await page.eval(`
      const card = [...document.querySelectorAll('#model-macro-aspects-list [data-macro-node-id]')].find(c =>
        c.innerText.includes('Articulación del PEP con resultados de aprendizaje'));
      card.querySelector('.btn-macro-toggle-off').click();
      return true;
    `);
    await waitFor(() => page.eval(`Boolean(document.getElementById('confirm-dialog')?.open)`), 'modal al desactivar aspecto');
    await page.eval(`document.getElementById('confirm-dialog-cancel').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('confirm-dialog')?.open`), 'modal cerrado al cancelar');
    assert.equal(srv.getRpcLog().filter(c => c.action === 'siac43ModelMutate').length, 0,
      'Cancelar desactivación no debe disparar RPC');

    await page.eval(`
      const card = [...document.querySelectorAll('#model-macro-aspects-list [data-macro-node-id]')].find(c =>
        c.innerText.includes('Articulación del PEP con resultados de aprendizaje'));
      card.querySelector('.btn-macro-toggle-off').click();
      return true;
    `);
    await waitFor(() => page.eval(`Boolean(document.getElementById('confirm-dialog')?.open)`), 'modal abierto para confirmar desactivación');
    await page.eval(`document.getElementById('confirm-dialog-accept').click(); return true;`);
    await waitFor(() => page.eval(`
      const card = [...document.querySelectorAll('#model-macro-aspects-list [data-macro-node-id]')].find(c =>
        c.innerText.includes('Articulación del PEP con resultados de aprendizaje'));
      return Boolean(card) && card.innerText.includes('Inactivo') && Boolean(card.querySelector('.btn-macro-toggle-on'));
    `), 'aspecto marcado como Inactivo tras confirmación');

    // Reactivar el aspecto para propagarlo al borrador activo
    await page.eval(`
      const card = [...document.querySelectorAll('#model-macro-aspects-list [data-macro-node-id]')].find(c =>
        c.innerText.includes('Articulación del PEP con resultados de aprendizaje'));
      card.querySelector('.btn-macro-toggle-on').click();
      return true;
    `);
    await waitFor(() => page.eval(`
      const card = [...document.querySelectorAll('#model-macro-aspects-list [data-macro-node-id]')].find(c =>
        c.innerText.includes('Articulación del PEP con resultados de aprendizaje'));
      return Boolean(card) && Boolean(card.querySelector('.btn-macro-toggle-off'));
    `), 'aspecto reactivado');

    // Propagar cambios a borrador activo vía #btn-model-propagate-drafts (#confirm-dialog)
    await page.eval(`document.getElementById('btn-model-propagate-drafts').click(); return true;`);
    await waitFor(() => page.eval(`Boolean(document.getElementById('confirm-dialog')?.open)`), 'confirmación de propagación a borradores');
    await page.eval(`document.getElementById('confirm-dialog-accept').click(); return true;`);
    await waitFor(() => page.eval(`document.getElementById('toast-region').innerText.includes('Cambios propagados a borradores activos.')`),
      'toast de propagación a borradores activos');

    // Verificar en Informes (como coordinación del programa) y en notificación model_updated que el informe activo refleja los cambios
    await logout();
    await loginViaGoogle('planeacion.ucc@gmail.com');
    await waitFor(() => page.eval(`!document.getElementById('notify-badge').hidden && document.getElementById('notify-bell')`),
      'notificación de actualización del modelo para coordinación');
    await page.eval(`document.getElementById('notify-bell').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('notify-drawer').hidden && document.getElementById('notify-list').innerText.includes('Actualización del modelo')`),
      'drawer muestra notificación Actualización del modelo');
    await page.eval(`document.getElementById('notify-close-btn').click(); return true;`);

    await page.eval(`document.querySelector('[data-tab="reports"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-reports').hidden`), 'pestaña Informes');
    await page.eval(`
      const lvl = document.getElementById('filter-level');
      lvl.value = 'pregrado';
      lvl.dispatchEvent(new Event('change', { bubbles: true }));
      const fac = document.getElementById('filter-faculty');
      fac.value = 'fac-ing';
      fac.dispatchEvent(new Event('change', { bubbles: true }));
      const prog = document.getElementById('filter-program');
      const sysOpt = [...prog.options].find(o => o.textContent.includes('Ingeniería de Sistemas'));
      prog.value = sysOpt.value;
      prog.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    `);
    await waitFor(() => page.eval(`
      const secText = document.getElementById('sections')?.innerText || '';
      return !document.getElementById('report-space').hidden &&
        secText.includes('Coherencia del PEP con el proyecto institucional') &&
        secText.includes('Articulación del PEP con resultados de aprendizaje');
    `), 'informe activo refleja aspecto renombrado y nuevo aspecto agregado');

    // Sub-vista B: Matriz institucional Acuerdo 01 (volviendo con owner_admin siac44fundadordemo@gmail.com)
    await logout();
    await loginViaGoogle('siac44fundadordemo@gmail.com');
    await openModelSubtab();
    await page.eval(`
      const mf = document.getElementById('model-matrix-factor');
      mf.value = 'F1';
      mf.dispatchEvent(new Event('change', { bubbles: true }));
      const mc = document.getElementById('model-matrix-characteristic');
      mc.value = 'CH-01';
      mc.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    `);
    await waitFor(() => page.eval(`document.getElementById('model-matrix-aspects-list').innerText.includes('ASP-01')`),
      'ASP-01 visible en Matriz Acuerdo 01 -> F1 -> CH-01');

    // Verificar que los aspectos oficiales muestran etiqueta Oficial protegido y no tienen botón eliminar habilitado
    const officialProt = await page.eval(`
      const card = document.querySelector('[data-aspect-code="ASP-01"]');
      return {
        text: card ? card.innerText : '',
        hasEnabledDelete: Boolean(card && card.querySelector('.btn-matrix-delete:not([disabled])')),
      };
    `);
    assert.match(officialProt.text, /Oficial protegido/);
    assert.equal(officialProt.hasEnabledDelete, false, 'Aspecto oficial ASP-01 no debe tener botón eliminar habilitado');

    // Editar aspecto oficial ASP-01 (texto y áreas)
    await page.eval(`
      document.querySelector('[data-aspect-code="ASP-01"] .btn-matrix-edit').click();
      return true;
    `);
    await waitFor(() => page.eval(`!document.getElementById('model-matrix-edit-panel').hidden`), 'panel de edición de aspecto de Matriz');
    await page.eval(`
      const form = document.getElementById('model-matrix-edit-form');
      form.elements.text.value = 'Coherencia del PEP con el Proyecto Institucional y políticas UCC 2026.';
      const plaLead = [...document.querySelectorAll('#model-matrix-edit-lead input')].find(i => i.value === 'PLA');
      if (plaLead && !plaLead.checked) {
        plaLead.checked = true;
        plaLead.dispatchEvent(new Event('change', { bubbles: true }));
      }
      form.requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`
      document.getElementById('toast-region').innerText.includes('Aspecto actualizado correctamente.') &&
      document.getElementById('model-matrix-aspects-list').innerText.includes('Coherencia del PEP con el Proyecto Institucional y políticas UCC 2026.')
    `), 'ASP-01 actualizado con toast');

    // Crear nuevo aspecto en CH-01
    await page.eval(`
      const form = document.getElementById('model-matrix-create-form');
      form.elements.text.value = 'Evaluación periódica de pertinencia curricular 2026';
      const leadChk = [...document.querySelectorAll('#model-matrix-create-lead input')].find(i => i.value === 'PLA');
      if (leadChk) {
        leadChk.checked = true;
        leadChk.dispatchEvent(new Event('change', { bubbles: true }));
      }
      form.requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`
      document.getElementById('toast-region').innerText.includes('Nuevo aspecto agregado a la característica seleccionada.') &&
      document.getElementById('model-matrix-aspects-list').innerText.includes('Evaluación periódica de pertinencia curricular 2026')
    `), 'nuevo aspecto agregado en CH-01');

    // Reordenar aspectos en CH-01 (subir el nuevo aspecto)
    await page.eval(`
      const cards = [...document.querySelectorAll('#model-matrix-aspects-list [data-aspect-code]')];
      const newCard = cards.find(c => c.innerText.includes('Evaluación periódica de pertinencia curricular 2026'));
      newCard.querySelector('.btn-matrix-up').click();
      return true;
    `);
    await waitFor(() => page.eval(`
      const cards = [...document.querySelectorAll('#model-matrix-aspects-list [data-aspect-code]')];
      return cards.length >= 2 && cards[0].innerText.includes('Evaluación periódica de pertinencia curricular 2026');
    `), 'nuevo aspecto de Matriz reordenado al primer lugar en CH-01');

    // Consultar historial del modelo en #model-history-list
    const historyText = await page.eval(`document.getElementById('model-history-list').innerText`);
    assert.match(historyText, /Coherencia|Articulación|ASP-01|Evaluación periódica/);

    // Verificar responsive móvil 390x844 en Administración -> Modelo de evaluación
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
    });
    const mobileModel = await page.eval(`({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    })`);
    assert.ok(mobileModel.scrollWidth <= mobileModel.innerWidth,
      `Desbordamiento horizontal en móvil Modelo de evaluación: ${mobileModel.scrollWidth} > ${mobileModel.innerWidth}`);
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1366, height: 850, deviceScaleFactor: 1, mobile: false,
    });

    // Recarga completa del navegador (Page.reload) y re-verificación de persistencia en ambos niveles
    await page.send('Page.reload', { ignoreCache: true });
    await waitFor(() => page.eval(`Boolean(document.getElementById('google-signin-btn'))`), 'pantalla de ingreso tras recarga');
    await loginViaGoogle('siac44fundadordemo@gmail.com');
    await openModelSubtab();

    await page.eval(`
      const mSel = document.getElementById('model-macro-select');
      mSel.value = 'alta-2025';
      mSel.dispatchEvent(new Event('change', { bubbles: true }));
      const fSel = document.getElementById('model-macro-factor');
      fSel.value = 'p868';
      fSel.dispatchEvent(new Event('change', { bubbles: true }));
      const pSel = document.getElementById('model-macro-parent');
      pSel.value = 'p871';
      pSel.dispatchEvent(new Event('change', { bubbles: true }));
      const mf = document.getElementById('model-matrix-factor');
      mf.value = 'F1';
      mf.dispatchEvent(new Event('change', { bubbles: true }));
      const mc = document.getElementById('model-matrix-characteristic');
      mc.value = 'CH-01';
      mc.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    `);
    await waitFor(() => page.eval(`
      const macroTxt = document.getElementById('model-macro-aspects-list').innerText;
      const matrixTxt = document.getElementById('model-matrix-aspects-list').innerText;
      return macroTxt.includes('Coherencia del PEP con el proyecto institucional') &&
        macroTxt.includes('Articulación del PEP con resultados de aprendizaje') &&
        matrixTxt.includes('Coherencia del PEP con el Proyecto Institucional y políticas UCC 2026.') &&
        matrixTxt.includes('Evaluación periódica de pertinencia curricular 2026');
    `), 'cambios de Macroestructura y Matriz Acuerdo 01 persisten tras recarga completa');

    const persistedOrders = await page.eval(`({
      macroFirst: document.querySelectorAll('#model-macro-aspects-list [data-macro-node-id]')[0]?.innerText || '',
      matrixFirst: document.querySelectorAll('#model-matrix-aspects-list [data-aspect-code]')[0]?.innerText || '',
    })`);
    assert.match(persistedOrders.macroFirst, /Articulación del PEP con resultados de aprendizaje/);
    assert.match(persistedOrders.matrixFirst, /Evaluación periódica de pertinencia curricular 2026/);
  } finally {
    if (browser) await browser.close();
    await srv.close();
  }
});

test('Chromium E2E SIAC 4.3 Task 2: Navegación superior, includeBundle (1 RPC), Doble Autorización Programas, Archivado Informes, Guía Estados y Teclado', chromiumGate, async () => {
  const { startServer } = require(DEV43_SCRIPT);
  const srv = await startServer({ port: 0, seedAutorIng: true });
  let browser = null;
  let page = null;

  async function loginViaGoogle(email) {
    browser.clearPopupQueue();
    await waitFor(() => page.eval(`Boolean(document.getElementById('google-signin-btn')) && !document.getElementById('entry').hidden`),
      `botón Continuar con Google visible para ${email}`);
    await page.eval(`document.getElementById('google-signin-btn').click(); return true;`);
    await browser.waitPopupAndSelect(email);
    await waitFor(() => page.eval(`!document.getElementById('workspace').hidden && Boolean(document.body.dataset.siacReady === '1')`),
      `espacio de trabajo listo para ${email}`);
  }

  async function logout() {
    await page.eval(`document.getElementById('logout-btn').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('entry').hidden && document.getElementById('workspace').hidden`),
      'regreso a pantalla de ingreso');
  }

  try {
    browser = await launchChromium();
    page = browser.page;
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1366, height: 768, deviceScaleFactor: 1, mobile: false,
    });
    await page.send('Page.navigate', { url: srv.url });
    await waitFor(() => page.eval(`Boolean(document.getElementById('google-signin-btn'))`), 'pantalla de ingreso');

    // 1. Medición de rendimiento includeBundle: carga inicial de owner_admin en exactamente 1 RPC (siac43MyWorkspace)
    srv.resetRpcLog();
    const loginStarted = Date.now();
    await loginViaGoogle('siac44fundadordemo@gmail.com');
    const loginRpcCalls = srv.getRpcLog().filter(c => c.method === 'rpc');
    assert.equal(loginRpcCalls.length, 1,
      `La carga inicial debe ejecutar exactamente 1 RPC (includeBundle: true), ejecutó ${loginRpcCalls.length}: ${JSON.stringify(loginRpcCalls)}`);
    assert.equal(loginRpcCalls[0].action, 'siac43MyWorkspace');
    assert.equal(loginRpcCalls[0].includeBundle, true);
    if (process.env.SIAC43_E2E_METRICS) {
      console.log(`Mi espacio (propietario): ${loginRpcCalls.length} RPC de datos, ${Date.now() - loginStarted} ms con diálogo OIDC local.`);
    }

    // Verificar navegación superior en escritorio y ausencia de alias internos.
    const desktop1366Check = await page.eval(`({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      topNavigation: document.querySelector('#workspace > nav[role="tablist"]')?.nextElementSibling
        .compareDocumentPosition(document.getElementById('tab-workspace')) & Node.DOCUMENT_POSITION_FOLLOWING,
      hasTablePrograms: Boolean(document.querySelector('#workspace-programs-host table')),
      hasInvalidActor: document.body.innerText.includes('@actors.siac.invalid'),
      guideVisibleDirectly: (() => {
        const g = document.getElementById('workspace-status-guide');
        return Boolean(g && !g.hidden && g.offsetHeight > 50 && !g.querySelector('details:not([open])'));
      })(),
      enElabWrap: (() => {
        const badges = [...document.querySelectorAll('.status-badge.status-en_elaboracion')];
        const b = badges.find(el => el.offsetParent !== null);
        if (!b) return null;
        const st = getComputedStyle(b);
        return { whiteSpace: st.whiteSpace, rects: b.getClientRects().length, text: b.innerText };
      })(),
    })`);
    assert.ok(desktop1366Check.scrollWidth <= desktop1366Check.innerWidth,
      `Desbordamiento horizontal 1366x768: ${desktop1366Check.scrollWidth} > ${desktop1366Check.innerWidth}`);
    assert.ok(desktop1366Check.topNavigation, 'La navegación de módulos debe preceder al panel de trabajo');
    assert.equal(desktop1366Check.hasTablePrograms, true, 'Mi espacio -> Programas debe renderizar tabla compacta');
    assert.equal(desktop1366Check.hasInvalidActor, false, 'No debe exponer @actors.siac.invalid');
    assert.equal(desktop1366Check.guideVisibleDirectly, true, 'Guía de estados debe estar visible directamente sin <details> colapsado');
    assert.ok(desktop1366Check.enElabWrap && desktop1366Check.enElabWrap.whiteSpace === 'nowrap' && desktop1366Check.enElabWrap.rects === 1,
      `Badge "En elaboración" debe tener white-space: nowrap y 1 línea: ${JSON.stringify(desktop1366Check.enElabWrap)}`);

    // Verificar 1920x1080
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false,
    });
    const desktop1920Check = await page.eval(`({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    })`);
    assert.ok(desktop1920Check.scrollWidth <= desktop1920Check.innerWidth,
      `Desbordamiento horizontal 1920x1080: ${desktop1920Check.scrollWidth} > ${desktop1920Check.innerWidth}`);

    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1366, height: 768, deviceScaleFactor: 1, mobile: false,
    });

    // 2. Informes simplificado: SIN #create-program-panel ni #program-form; cambiar programa sin informes cierra previo y muestra estado vacío útil
    await page.eval(`document.querySelector('[data-tab="reports"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-reports').hidden`), 'pestaña Informes visible');

    const reportsClean = await page.eval(`({
      hasProgramPanelInReports: Boolean(document.querySelector('#tab-reports #create-program-panel')),
      hasProgramFormInReports: Boolean(document.querySelector('#tab-reports #program-form')),
      createSummary: document.querySelector('#create-report-details summary')?.textContent.trim() || '',
    })`);
    assert.equal(reportsClean.hasProgramPanelInReports, false, '#tab-reports NO debe contener #create-program-panel');
    assert.equal(reportsClean.hasProgramFormInReports, false, '#tab-reports NO debe contener #program-form');
    assert.equal(reportsClean.createSummary, 'Crear informe nuevo');

    // Primero abrir Ingeniería de Sistemas, luego cambiar a un programa sin informes -> cierra #report-space y muestra estado vacío útil sin error
    await page.eval(`
      const fp = document.getElementById('filter-program');
      const ingOpt = [...fp.options].find(o => o.textContent.includes('Ingeniería de Sistemas'));
      fp.value = ingOpt.value;
      fp.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    `);
    await waitFor(() => page.eval(`!document.getElementById('report-space').hidden`), 'informe de Ingeniería abierto');

    await page.eval(`
      const fp = document.getElementById('filter-program');
      const derOpt = [...fp.options].find(o => o.textContent.includes('Derecho'));
      fp.value = derOpt.value;
      fp.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    `);
    await waitFor(() => page.eval(`
      document.getElementById('report-space').hidden &&
      !document.getElementById('reports-empty-state').hidden &&
      document.getElementById('reports-empty-state').innerText.includes('Este programa todavía no tiene informes de autoevaluación') &&
      document.getElementById('error').hidden
    `), 'cambiar a programa sin informes cierra contexto previo y muestra estado vacío sin errores');

    // Una respuesta retrasada a un informe anterior no puede reabrir su editor.
    srv.resetRpcLog();
    srv.setFault({ action: 'workflowGet', delayMs: 400, once: true });
    await page.eval(`
      const fp = document.getElementById('filter-program');
      fp.value = [...fp.options].find(o => o.textContent.includes('Ingeniería de Sistemas')).value;
      fp.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    `);
    await waitFor(() => srv.getRpcLog().some(call => call.action === 'workflowGet'), 'lectura retrasada en curso');
    await page.eval(`
      const fp = document.getElementById('filter-program');
      fp.value = [...fp.options].find(o => o.textContent.includes('Derecho')).value;
      fp.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    `);
    await waitFor(() => srv.getRpcLog().some(call => call.action === 'workflowGet' && call.completed),
      'lectura retrasada entregada');
    assert.equal(await page.eval(`document.getElementById('report-space').hidden`), true);
    assert.doesNotMatch(await page.eval(`document.getElementById('status').innerText`), /Cargando informe/,
      'cancelar la lectura también retira el aviso de carga anterior');

    // 3. Administración: 5 submódulos + navegación por teclado + Programas académicos + Solicitud con validación de duplicados y doble autorización
    await page.eval(`document.querySelector('[data-tab="admin"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-admin').hidden`), 'pestaña Administración visible');

    // Verificar los 5 subtabs y navegación por teclado (ArrowRight)
    const adminTabsInfo = await page.eval(`
      const ids = ['admin-subtab-users', 'admin-subtab-programs', 'admin-subtab-model', 'admin-subtab-approvals', 'admin-subtab-history'];
      return ids.map(id => ({ id, exists: Boolean(document.getElementById(id)), role: document.getElementById(id)?.getAttribute('role') }));
    `);
    for (const item of adminTabsInfo) {
      assert.equal(item.exists, true, `Debe existir #${item.id}`);
      assert.equal(item.role, 'tab', `#${item.id} debe tener role="tab"`);
    }

    await page.eval(`
      const u = document.getElementById('admin-subtab-users');
      u.focus();
      u.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      return true;
    `);
    await waitFor(() => page.eval(`!document.getElementById('admin-programs-panel').hidden && document.getElementById('admin-subtab-programs').getAttribute('aria-selected') === 'true'`),
      'navegación por teclado ArrowRight activa subtab Programas académicos');
    await waitFor(() => page.eval(`document.querySelectorAll('#admin-programs-table-host tbody tr').length >= 22`),
      'tabla compacta de 22 programas en Administración -> Programas académicos');

    // El propietario retira temporalmente los aprobadores de la fixture. Aviso, no bloqueo de solicitud.
    await page.eval(`
      document.getElementById('admin-subtab-approvals').click();
      const checked = [...document.querySelectorAll('#approvers-candidates-host input:checked')];
      window.__fixtureApprovers = checked.map(i => i.value);
      checked.forEach(i => { i.checked = false; });
      document.getElementById('approvers-config-form').requestSubmit();
      return checked.length;
    `).then(count => assert.equal(count, 2, 'la configuración inicial conserva ambos aprobadores'));
    await waitFor(() => page.eval(`document.getElementById('approvers-summary-note').innerText.includes('No hay aprobadores')`),
      'designación explícita actualizada');
    await page.eval(`document.getElementById('admin-subtab-programs').click(); return true;`);
    assert.match(await page.eval(`document.getElementById('catalog-approval-warning').innerText`), /No hay otro aprobador/);

    // Abrir diálogo #program-request-modal al pulsar "Solicitar nuevo programa"
    await page.eval(`document.getElementById('btn-program-request-new').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('program-request-modal').hidden && document.getElementById('program-request-modal').open`),
      'modal de solicitud de programa abierto');
    assert.match(await page.eval(`document.getElementById('program-request-approver-warning').innerText`), /No hay otro aprobador/);

    // Validación incompleta sin Nivel o Facultad
    srv.resetRpcLog();
    await page.eval(`
      document.getElementById('program-level').value = '';
      document.getElementById('program-faculty').value = '';
      document.getElementById('program-name').value = 'Programa Sin Nivel';
      document.getElementById('program-request-reason').value = 'Justificación válida de prueba';
      document.getElementById('program-form').requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`!document.getElementById('error').hidden && document.getElementById('error').innerText.trim().length > 0`),
      'error visible al intentar solicitar programa sin nivel ni facultad');
    assert.equal(srv.getRpcLog().filter(c => c.action === 'siac43ProgramRequestCreate').length, 0);

    // Duplicado exacto sin tilde: "Ingenieria de Sistemas" -> alerta, bloquea y ofrece "Seleccionar existente"
    await page.eval(`
      document.getElementById('program-level').value = 'pregrado';
      document.getElementById('program-faculty').value = 'fac-ing';
      const nameInput = document.getElementById('program-name');
      nameInput.value = 'Ingenieria de Sistemas';
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    `);
    await waitFor(() => page.eval(`
      const alertBox = document.getElementById('program-dup-alert');
      return Boolean(alertBox && !alertBox.hidden && alertBox.innerText.includes('Ingeniería de Sistemas') &&
        alertBox.innerText.includes('Seleccionar existente'));
    `), 'alerta de coincidencia exacta con botón Seleccionar existente');

    srv.resetRpcLog();
    await page.eval(`document.getElementById('program-form').requestSubmit(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('error').hidden && document.getElementById('error').innerText.includes('existe')`),
      'bloqueo de envío para duplicado exacto');
    assert.equal(srv.getRpcLog().filter(c => c.action === 'siac43ProgramRequestCreate').length, 0);

    // Error tipográfico: "Ingeniería de Sistemass" -> "¿Quisiste decir Ingeniería de Sistemas?" + confirmación + justificación
    await page.eval(`
      const nameInput = document.getElementById('program-name');
      nameInput.value = 'Ingeniería de Sistemass';
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    `);
    await waitFor(() => page.eval(`
      const alertBox = document.getElementById('program-dup-alert');
      const simBox = document.getElementById('program-similar-confirm-box');
      return Boolean(alertBox && !alertBox.hidden && /Quisiste decir.*Ingeniería de Sistemas/i.test(alertBox.innerText) &&
        alertBox.innerText.includes('Seleccionar existente') &&
        simBox && !simBox.hidden);
    `), 'advertencia de similitud con ¿Quisiste decir Ingeniería de Sistemas? y caja de confirmación');

    srv.resetRpcLog();
    await page.eval(`
      document.getElementById('program-similar-confirm').checked = false;
      document.getElementById('program-similar-justification').value = '';
      document.getElementById('program-form').requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`!document.getElementById('error').hidden && /justificaci/i.test(document.getElementById('error').innerText)`),
      'requiere confirmación y justificación para nombre similar');
    assert.equal(srv.getRpcLog().filter(c => c.action === 'siac43ProgramRequestCreate').length, 0);

    // Enviar solicitud válida: Posgrado / Ingeniería / "Maestría en Analítica de Datos" / SNIES 109988 / MAD-01 / Bogotá
    await page.eval(`
      document.getElementById('program-level').value = 'posgrado';
      document.getElementById('program-faculty').value = 'fac-ing';
      const nameInput = document.getElementById('program-name');
      nameInput.value = 'Maestría en Analítica de Datos';
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('program-snies').value = '109988';
      document.getElementById('program-code').value = 'MAD-01';
      document.getElementById('program-campus').value = 'Bogotá';
      document.getElementById('program-request-reason').value = 'Creación aprobada por Consejo Académico';
      return true;
    `);
    await waitFor(() => page.eval(`
      document.getElementById('program-dup-alert').hidden &&
      document.getElementById('program-similar-confirm-box').hidden
    `), 'alertas limpias para nombre nuevo distinto');
    await page.eval(`document.getElementById('program-form').requestSubmit(); return true;`);
    await waitFor(() => page.eval(`
      document.getElementById('program-request-modal').hidden &&
      (document.getElementById('toast-region').innerText.includes('Solicitud') ||
       document.getElementById('status').innerText.includes('Solicitud'))
    `), 'solicitud de nuevo programa enviada y modal cerrado');

    // Verificar que aparece en Solicitudes de autorización con badge, prohibición de autoaprobación, y NO existe aún en catálogo activo
    await page.eval(`document.getElementById('admin-subtab-approvals').click(); return true;`);
    await waitFor(() => page.eval(`
      !document.getElementById('admin-approvals-panel').hidden &&
      document.getElementById('approvals-pending-list').innerText.includes('Maestría en Analítica de Datos')
    `), 'solicitud pendiente visible en Solicitudes de autorización');
    const selfGovCheck = await page.eval(`({
      badgeText: document.getElementById('admin-approvals-pending-badge')?.textContent || '',
      pendingText: document.getElementById('approvals-pending-list').innerText,
      hasApproveBtn: Boolean(document.querySelector('#approvals-pending-list .btn-req-approve')),
      inActiveTable: document.getElementById('admin-programs-table-host').innerText.includes('Maestría en Analítica de Datos'),
    })`);
    assert.equal(selfGovCheck.badgeText, '1');
    assert.match(selfGovCheck.pendingText, /La autoaprobación está prohibida/i);
    assert.match(selfGovCheck.pendingText, /No hay otro aprobador/);
    assert.match(selfGovCheck.pendingText, /SNIES: 109988/, 'quien decide puede leer el dato que se propone incorporar');
    assert.equal(selfGovCheck.hasApproveBtn, false, 'El solicitante no debe ver botón Aprobar sobre su propia solicitud');
    assert.equal(selfGovCheck.inActiveTable, false, 'El programa NO debe aparecer en catálogo activo antes de 2.ª aprobación');
    await page.eval(`
      for (const input of document.querySelectorAll('#approvers-candidates-host input')) {
        input.checked = window.__fixtureApprovers.includes(input.value);
      }
      document.getElementById('approvers-config-form').requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`document.getElementById('approvals-pending-list').innerText.includes('Maestría en Analítica de Datos') &&
      !document.getElementById('approvals-pending-list').innerText.includes('No hay otro aprobador')`), 'aviso deja de aplicar al volver a designar');

    // 4. 2.º aprobador (siac44.planeacion.demo@gmail.com) aprueba la solicitud
    await logout();
    await loginViaGoogle('siac44.planeacion.demo@gmail.com');
    await page.eval(`document.querySelector('[data-tab="admin"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-admin').hidden`), 'Administración para 2.º aprobador');
    await page.eval(`document.getElementById('admin-subtab-approvals').click(); return true;`);
    assert.equal(await page.eval(`document.getElementById('approvers-config-form').hidden`), true,
      'el administrador que no es dueño no puede designar aprobadores');
    await waitFor(() => page.eval(`
      !document.getElementById('admin-approvals-panel').hidden &&
      Boolean(document.querySelector('#approvals-pending-list .btn-req-approve'))
    `), 'botón Aprobar visible para 2.º aprobador');

    await page.eval(`document.querySelector('#approvals-pending-list .btn-req-approve').click(); return true;`);
    await waitFor(() => page.eval(`Boolean(document.getElementById('confirm-dialog')?.open)`), 'confirmación de aprobación de programa');
    await page.eval(`document.getElementById('confirm-dialog-accept').click(); return true;`);
    await waitFor(() => page.eval(`
      document.getElementById('approvals-history-list').innerText.includes('Maestría en Analítica de Datos') &&
      document.getElementById('approvals-history-list').innerText.includes('Aprobada')
    `), 'solicitud aprobada y registrada en historial de solicitudes');

    // 5. Regresar como siac44fundadordemo@gmail.com: verificar Mi espacio -> Programas (tabla compacta + cascada)
    await logout();
    await loginViaGoogle('siac44fundadordemo@gmail.com');
    await waitFor(() => page.eval(`
      const txt = document.getElementById('workspace-programs-host')?.innerText || '';
      return txt.includes('Maestría en Analítica de Datos') &&
        txt.includes('Posgrado') &&
        txt.includes('Ingeniería') &&
        txt.includes('109988');
    `), 'Maestría en Analítica de Datos visible en tabla de Mi espacio -> Programas');

    await page.eval(`
      const lvl = document.getElementById('ws-filter-level');
      lvl.value = 'posgrado';
      lvl.dispatchEvent(new Event('change', { bubbles: true }));
      const fac = document.getElementById('ws-filter-faculty');
      fac.value = 'fac-ing';
      fac.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    `);
    await waitFor(() => page.eval(`
      const opts = [...document.getElementById('ws-filter-program').options].map(o => o.textContent);
      return opts.some(t => t.includes('Maestría en Analítica de Datos')) &&
        !opts.some(t => t.includes('Ingeniería de Sistemas'));
    `), 'filtro en cascada Nivel Posgrado -> Facultad Ingeniería filtra #ws-filter-program');

    await page.eval(`
      const progSel = document.getElementById('ws-filter-program');
      const madOpt = [...progSel.options].find(o => o.textContent.includes('Maestría en Analítica de Datos'));
      progSel.value = madOpt.value;
      progSel.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    `);
    await waitFor(() => page.eval(`
      const txt = document.getElementById('workspace-programs-host')?.innerText || '';
      return txt.includes('Maestría en Analítica de Datos') && !txt.includes('Administración de Empresas');
    `), 'tabla filtrada por programa en Mi espacio -> Programas');
    await page.eval(`document.getElementById('ws-filter-reset').click(); return true;`);

    // 6. Creación real de informe con alta-2025 + Archivado / Restauración de borrador
    await page.eval(`document.querySelector('[data-tab="reports"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-reports').hidden`), 'pestaña Informes');
    await page.eval(`
      const det = document.getElementById('create-report-details');
      if (det) det.open = true;
      return true;
    `);
    const macroOptions = await page.eval(`[...document.getElementById('report-macro').options].map(o => o.value)`);
    assert.ok(macroOptions.includes('alta-2025'), '#report-macro debe incluir alta-2025');
    assert.ok(macroOptions.includes('condiciones-2025'), '#report-macro debe incluir condiciones-2025');

    await page.eval(`
      const lvl = document.getElementById('report-create-level');
      lvl.value = 'posgrado';
      lvl.dispatchEvent(new Event('change', { bubbles: true }));
      const fac = document.getElementById('report-create-faculty');
      fac.value = 'fac-ing';
      fac.dispatchEvent(new Event('change', { bubbles: true }));
      const cp = document.getElementById('create-program');
      const madOpt = [...cp.options].find(o => o.textContent.includes('Maestría en Analítica de Datos'));
      cp.value = madOpt.value;
      cp.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('report-macro').value = 'alta-2025';
      document.getElementById('report-title').value = 'Autoevaluación Maestría Analítica 2026';
      document.getElementById('report-form').requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`
      !document.getElementById('report-space').hidden &&
      document.getElementById('active-report').innerText.includes('Autoevaluación Maestría Analítica 2026') &&
      document.querySelectorAll('#sections button').length > 10
    `), 'informe creado se abre automáticamente con factores, características y aspectos');

    // Archivar borrador del informe recién creado -> exige motivo -> desaparece -> Ver archivados -> Restaurar
    await page.eval(`document.getElementById('btn-archive-report').click(); return true;`);
    await waitFor(() => page.eval(`Boolean(document.getElementById('confirm-dialog')?.open) && !document.getElementById('confirm-dialog-reason-wrap').hidden`),
      'diálogo de archivo con motivo obligatorio');
    await page.eval(`
      document.getElementById('confirm-dialog-reason').value = '';
      document.getElementById('confirm-dialog-accept').click();
      return true;
    `);
    await waitFor(() => page.eval(`Boolean(document.getElementById('confirm-dialog')?.open) && !document.getElementById('confirm-dialog-reason-error').hidden`),
      'bloquea archivo si no se ingresa motivo');
    await page.eval(`
      document.getElementById('confirm-dialog-reason').value = 'Borrador de prueba para archivar y restaurar';
      document.getElementById('confirm-dialog-accept').click();
      return true;
    `);
    await waitFor(() => page.eval(`
      document.getElementById('report-space').hidden &&
      ![...document.getElementById('open-report').options].some(o => o.textContent.includes('Autoevaluación Maestría Analítica 2026'))
    `), 'informe archivado oculto de #open-report');

    await page.eval(`
      const tog = document.getElementById('reports-show-archived-toggle');
      tog.checked = true;
      tog.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    `);
    await waitFor(() => page.eval(`
      !document.getElementById('reports-archived-panel').hidden &&
      document.getElementById('reports-archived-list').innerText.includes('Autoevaluación Maestría Analítica 2026')
    `), 'informe archivado visible al activar Ver archivados');
    await page.eval(`document.querySelector('#reports-archived-list .btn-restore-report').click(); return true;`);
    await waitFor(() => page.eval(`Boolean(document.getElementById('confirm-dialog')?.open)`), 'confirmación de restauración');
    await page.eval(`document.getElementById('confirm-dialog-accept').click(); return true;`);
    assert.equal(await page.eval(`document.getElementById('confirm-dialog').open && !document.getElementById('confirm-dialog-reason-error').hidden`), true,
      'la restauración también requiere motivo');
    await page.eval(`
      document.getElementById('confirm-dialog-reason').value = 'Retomar la elaboración del borrador';
      document.getElementById('confirm-dialog-accept').click();
      return true;
    `);
    await waitFor(() => page.eval(`
      [...document.getElementById('open-report').options].some(o => o.textContent.includes('Autoevaluación Maestría Analítica 2026'))
    `), 'informe restaurado reaparece en #open-report');

    // 7. Recarga completa (Page.reload) + Historial administrativo sin @actors.siac.invalid + Errores comprensibles
    await page.send('Page.reload', { ignoreCache: true });
    await waitFor(() => page.eval(`Boolean(document.getElementById('google-signin-btn'))`), 'pantalla de ingreso tras recarga');
    await loginViaGoogle('siac44fundadordemo@gmail.com');

    await waitFor(() => page.eval(`
      document.getElementById('workspace-programs-host').innerText.includes('Maestría en Analítica de Datos')
    `), 'Maestría en Analítica de Datos persiste en Mi espacio -> Programas tras recarga');

    await page.eval(`document.querySelector('[data-tab="admin"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-admin').hidden`), 'Administración tras recarga');
    await page.eval(`document.getElementById('admin-subtab-history').click(); return true;`);
    await waitFor(() => page.eval(`
      !document.getElementById('admin-history-panel').hidden &&
      document.querySelectorAll('#admin-history-table-host tbody tr').length >= 1
    `), 'Historial administrativo unificado renderizado en tabla');

    const historyText = await page.eval(`document.getElementById('admin-history-table-host').innerText`);
    assert.equal(historyText.includes('@actors.siac.invalid'), false, 'Historial administrativo no debe mostrar @actors.siac.invalid');
    assert.equal(await page.eval(`document.body.innerText.includes('@actors.siac.invalid')`), false, 'UI no debe mostrar @actors.siac.invalid');

    // Errores comprensibles ante códigos sin mensaje propio
    srv.setFault({ action: 'siac43UserAudit', code: 'NOT_FOUND', message: '', once: true });
    await page.eval(`document.getElementById('admin-history-refresh-btn').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('error').hidden && document.getElementById('error').innerText.trim().length > 15`),
      'mensaje de error comprensible para NOT_FOUND sin mensaje propio');
    const errTextNotFound = await page.eval(`document.getElementById('error').innerText`);
    assert.equal(errTextNotFound.includes('No se pudo completar la operación'), false);
    assert.match(errTextNotFound, /no existe|archivado|acceso cambió|Actualice/i);

    srv.setFault({ action: 'siac43UserAudit', code: 'INTERNAL', message: '', once: true });
    await page.eval(`document.getElementById('admin-history-refresh-btn').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('error').hidden && /incidencia|Reintentar|actualice/i.test(document.getElementById('error').innerText)`),
      'mensaje de error comprensible para INTERNAL sin mensaje genérico antiguo');

    // 8. La guía visible se limita a los cinco estados de sección.
    await page.eval(`document.querySelector('[data-tab="workspace"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-workspace').hidden`), 'Mi espacio visible');
    const guideRows = await page.eval(`[...document.querySelectorAll('#workspace-status-guide tbody tr')]
      .filter(row => row.getClientRects().length)
      .map(row => row.cells[0].querySelector('.status-badge')?.lastChild.textContent.trim())`);
    assert.deepEqual(guideRows, ['Pendiente', 'En elaboración', 'En revisión', 'Requiere ajustes', 'Aprobado']);

    // 9. Permisos por rol (autor.ing@gmail.com y revisor.ing@gmail.com) + ayuda contextual + Escape + móvil 390x844
    await logout();
    srv.resetRpcLog();
    await loginViaGoogle('autor.ing@gmail.com');
    assert.deepEqual(srv.getRpcLog().filter(c => c.method === 'rpc').map(c => [c.action, c.includeBundle]),
      [['siac43MyWorkspace', true]], 'el autor arranca con un solo RPC de datos');
    const authorView = await page.eval(`({
      adminHidden: document.querySelector('[data-tab="admin"]')?.hidden,
      createReportHidden: document.getElementById('create-report-details')?.hidden,
      wsProgramsText: document.getElementById('workspace-programs-host')?.innerText || '',
      filterProgramOptions: [...(document.getElementById('filter-program')?.options || [])]
        .filter(o => o.value)
        .map(o => o.textContent.trim()),
      reportMacroOptions: [...(document.getElementById('report-macro')?.options || [])]
        .filter(o => o.value)
        .map(o => o.value),
      helpBtnsCount: document.querySelectorAll('#my-tasks-list .status-help-btn').length,
    })`);
    assert.equal(authorView.adminHidden, true, 'Autor no debe ver pestaña Administración');
    assert.equal(authorView.createReportHidden, true, 'Autor no debe ver panel de creación de informe');
    assert.match(authorView.wsProgramsText, /Ingeniería de Sistemas/);
    assert.equal(authorView.wsProgramsText.includes('Maestría en Analítica de Datos'), false,
      'Autor aislado no debe ver programas fuera de su ámbito');
    assert.deepEqual(authorView.filterProgramOptions, ['Ingeniería de Sistemas'],
      'Autor aislado solo debe ver Ingeniería de Sistemas en #filter-program');
    assert.deepEqual(authorView.reportMacroOptions, [],
      'Autor aislado no debe recibir macroestructuras en #report-macro');
    assert.ok(authorView.helpBtnsCount >= 1, 'Debe mostrar botón de ayuda contextual .status-help-btn junto al estado');

    await page.eval(`document.querySelector('#my-tasks-list .status-help-btn').click(); return true;`);
    await waitFor(() => page.eval(`
      const box = document.getElementById('status-help-box');
      return Boolean(box && !box.hidden && box.innerText.trim().length > 20);
    `), 'ayuda contextual de estado visible al pulsar .status-help-btn');
    // Cerrar con teclado (Escape)
    await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true;`);
    await waitFor(() => page.eval(`document.getElementById('status-help-box').hidden`),
      'Escape cierra la ayuda contextual de estado');

    // Verificar .status-help-btn junto a #assignment-state dentro del editor
    await page.eval(`document.querySelector('#my-tasks-list .btn-open-task').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('section-detail').hidden && Boolean(document.querySelector('#assignment-state .status-help-btn'))`),
      'botón de ayuda de estado en #assignment-state del editor');

    browser.setNextDialogAccept(false);
    const cancelledSwitch = await page.eval(`
      const fp = document.getElementById('filter-program');
      const old = fp.value;
      const txt = document.getElementById('content');
      if (!old || txt.readOnly) throw new Error('Se necesita un informe seleccionado y una sección editable');
      const previousText = txt.value;
      txt.value = 'Borrador sin guardar al cambiar de programa';
      txt.dispatchEvent(new Event('input', { bubbles: true }));
      const exit = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(exit);
      fp.value = '';
      fp.dispatchEvent(new Event('change', { bubbles: true }));
      const result = { restored: fp.value === old, text: txt.value, editorVisible: !document.getElementById('report-space').hidden,
        blocksLeavingPage: exit.defaultPrevented };
      txt.value = previousText;
      txt.dispatchEvent(new Event('input', { bubbles: true }));
      return result;
    `);
    assert.deepEqual(cancelledSwitch, {
      restored: true, text: 'Borrador sin guardar al cambiar de programa', editorVisible: true, blocksLeavingPage: true,
    });

    // Un botón de reintento de una sección previa no puede guardar sobre otra sección.
    srv.setFault({ action: 'saveContent', code: 'UNREACHABLE', once: true });
    await page.eval(`
      const txt = document.getElementById('content');
      txt.value = 'Texto del reintento anterior';
      txt.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('content-form').requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`Boolean(document.querySelector('#toast-region .toast-error .toolbar button'))`), 'reintento visible tras guardar');
    srv.resetRpcLog();
    browser.setNextDialogAccept(true);
    await page.eval(`
      const next = [...document.querySelectorAll('#sections button')].find(btn => btn.getAttribute('aria-current') !== 'true');
      next.click();
      document.querySelector('#toast-region .toast-error .toolbar button').click();
      return true;
    `);
    await waitFor(() => page.eval(`!document.getElementById('status').innerText.includes('Guardando contenido')`), 'reintento fuera de contexto resuelto');
    assert.equal(srv.getRpcLog().filter(c => c.action === 'saveContent').length, 0);

    await logout();
    await loginViaGoogle('revisor.ing@gmail.com');
    const reviewerPrograms = await page.eval(`document.getElementById('workspace-programs-host')?.innerText || ''`);
    assert.match(reviewerPrograms, /Ingeniería de Sistemas/);
    assert.equal(reviewerPrograms.includes('Maestría en Analítica de Datos'), false,
      'Revisor aislado no debe ver programas fuera de su ámbito');

    // Responsive 390x844
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
    });
    const mobileTask2 = await page.eval(`({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    })`);
    assert.ok(mobileTask2.scrollWidth <= mobileTask2.innerWidth,
      `Desbordamiento horizontal en móvil Task 2: ${mobileTask2.scrollWidth} > ${mobileTask2.innerWidth}`);

    await page.eval(`document.querySelector('[data-tab="matrix"]').click(); return true;`);
    const mobileMatrix = await page.eval(`
      const table = document.getElementById('matrix-aspects-body').closest('table');
      const wrap = table.parentElement;
      wrap.focus({ preventScroll: true });
      wrap.scrollLeft = 160;
      return {
        pageWidth: document.documentElement.scrollWidth,
        viewport: window.innerWidth,
        tableWidth: table.offsetWidth,
        amountScrolled: wrap.scrollLeft,
        scrollHasKeyboardFocus: document.activeElement === wrap && wrap.tabIndex === 0,
        wrapLongWords: getComputedStyle(table.querySelector('th')).overflowWrap,
        factorCellWidth: table.rows[1].cells[1].clientWidth,
        factorTextWrap: getComputedStyle(table.rows[1].cells[1]).overflowWrap,
      };
    `);
    assert.ok(mobileMatrix.pageWidth <= mobileMatrix.viewport, 'la Matriz no desborda la página');
    assert.ok(mobileMatrix.tableWidth >= 560 && mobileMatrix.amountScrolled > 0, 'la Matriz mantiene ancho legible y desplazamiento interno');
    assert.equal(mobileMatrix.scrollHasKeyboardFocus, true, 'el contenedor de la tabla admite foco de teclado');
    assert.equal(mobileMatrix.wrapLongWords, 'normal', 'los encabezados no se parten letra por letra');
    assert.ok(mobileMatrix.factorCellWidth >= 150, 'la columna Factor permite leer palabras completas');
    assert.equal(mobileMatrix.factorTextWrap, 'normal', 'las palabras de la Matriz se conservan completas');
    await page.eval(`
      document.getElementById('matrix-aspects-body').closest('.table-scroll').scrollLeft = 0;
      document.getElementById('matrix-aspects-heading').scrollIntoView({ block: 'start' });
      return true;
    `);

    // Un mock anterior sin bundle no genera llamadas seriales ni habilita acciones incompletas.
    await logout();
    srv.setFault({ action: 'siac43MyWorkspace', delayMs: 500, omitBundle: true, once: true });
    srv.resetRpcLog();
    await page.eval(`document.getElementById('google-signin-btn').click(); return true;`);
    await browser.waitPopupAndSelect('autor.ing@gmail.com');
    await waitFor(() => srv.getRpcLog().some(c => c.action === 'siac43MyWorkspace' && !c.completed), 'consulta de permisos pendiente');
    assert.equal(await page.eval(`document.getElementById('workspace').hidden`), true,
      'no se muestra el espacio anterior mientras se cargan las autorizaciones de la nueva cuenta');
    await waitFor(() => page.eval(`!document.getElementById('workspace').hidden && document.body.dataset.siacReady === '1'`),
      'espacio limitado listo para autor sin bundle');
    assert.deepEqual(srv.getRpcLog().filter(c => c.method === 'rpc').map(c => [c.action, c.includeBundle]), [['siac43MyWorkspace', true]]);
    const limited = await page.eval(`({
      error: !document.getElementById('error').hidden,
      admin: !document.getElementById('nav-admin').hidden,
      report: !document.getElementById('nav-reports').hidden,
      profile: document.getElementById('my-profile-summary').innerText,
    })`);
    assert.equal(limited.error, false);
    assert.equal(limited.admin, false);
    assert.equal(limited.report, false);
    assert.match(limited.profile, /Andrés Ramírez/);
  } finally {
    if (browser) await browser.close();
    await srv.close();
  }
});

test('Chromium E2E SIAC 4.4: ingreso sin Google (código temporal, cambio obligatorio, recuperación) y perfiles acumulativos múltiples en Administración', chromiumGate, async () => {
  const { startServer } = require(DEV43_SCRIPT);
  const srv = await startServer({ port: 0, mailEnabled: true, mailQuota: 100 });
  let browser = null;
  let page = null;

  async function loginViaGoogle(email) {
    browser.clearPopupQueue();
    await waitFor(() => page.eval(`Boolean(document.getElementById('google-signin-btn')) && !document.getElementById('entry').hidden`),
      `botón Continuar con Google visible para ${email}`);
    await page.eval(`document.getElementById('google-signin-btn').click(); return true;`);
    await browser.waitPopupAndSelect(email);
    await waitFor(() => page.eval(`!document.getElementById('workspace').hidden && Boolean(document.body.dataset.siacReady === '1')`),
      `espacio de trabajo listo para ${email}`);
  }

  async function logout() {
    await page.eval(`document.getElementById('logout-btn').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('entry').hidden && document.getElementById('workspace').hidden`),
      'regreso a pantalla de ingreso');
  }

  try {
    browser = await launchChromium();
    page = browser.page;
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1366, height: 850, deviceScaleFactor: 1, mobile: false,
    });
    await page.send('Page.navigate', { url: srv.url });
    await waitFor(() => page.eval(`Boolean(document.getElementById('local-login-form'))`), 'formularios 4.4 en pantalla de ingreso');

    // 1. Superadmin invita docente no-Gmail con perfil acumulativo Autor desde Administración
    await loginViaGoogle('siac44fundadordemo@gmail.com');
    await page.eval(`document.querySelector('[data-tab="admin"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-admin').hidden`), 'Administración abierta');
    await page.eval(`
      const form = document.getElementById('admin-invite-form');
      form.elements.email.value = 'docente.externo@ucc.edu.co';
      form.elements.fullName.value = 'Docente Externo UCC';
      form.elements.areaId.value = 'PLA';
      const roleSel = form.querySelector('.grant-role');
      roleSel.value = 'autor';
      roleSel.dispatchEvent(new Event('change', { bubbles: true }));
      form.requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`document.getElementById('admin-users-list').innerText.includes('docente.externo@ucc.edu.co')`),
      'usuario no-Gmail invitado con perfil Autor');
    const inviteCardText = await page.eval(`document.querySelector('[data-user-email="docente.externo@ucc.edu.co"]').innerText`);
    assert.match(inviteCardText, /Autor/);

    const profiles = await page.eval(`
      [...document.querySelector('#invite-grants-host .grant-role').options]
        .filter(option => option.value).map(option => [option.textContent, option.disabled])`);
    assert.deepEqual(profiles, [['Consultor', false], ['Autor', false],
      ['Gestor de Planeación', false], ['Superadministrador', true]]);

    // 2. Usuario no-Gmail solicita código temporal de 6 dígitos, lo verifica y completa cambio obligatorio de contraseña
    await logout();
    await page.eval(`
      document.getElementById('local-code-details').open = true;
      document.getElementById('local-code-email').value = 'docente.externo@ucc.edu.co';
      document.getElementById('local-request-code-form').requestSubmit();
      return true;
    `);
    await waitFor(() => srv.state.sentEmails.some(m => m.to === 'docente.externo@ucc.edu.co' && /\b\d{6}\b/.test(m.body)),
      'correo con código temporal de 6 dígitos emitido');
    const code1 = /\b(\d{6})\b/.exec(srv.state.sentEmails.filter(m => m.to === 'docente.externo@ucc.edu.co').pop().body)[1];

    await page.eval(`
      document.getElementById('local-verify-email').value = 'docente.externo@ucc.edu.co';
      document.getElementById('local-verify-code').value = ${JSON.stringify(code1)};
      document.getElementById('local-verify-code-form').requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`!document.getElementById('local-force-password-panel').hidden && document.getElementById('entry-auth-methods').hidden`),
      'panel de cambio obligatorio de contraseña visible tras verificar código');

    await page.eval(`
      document.getElementById('local-new-password').value = 'ClaveInicialUCC_2026!';
      document.getElementById('local-confirm-password').value = 'ClaveInicialUCC_2026!';
      document.getElementById('local-change-password-form').requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`!document.getElementById('workspace').hidden && Boolean(document.body.dataset.siacReady === '1')`),
      'espacio de trabajo cargado tras cambio obligatorio de contraseña');
    const autorMeta = await page.eval(`document.getElementById('session-meta').innerText`);
    assert.match(autorMeta, /docente\.externo@ucc\.edu\.co/);
    assert.match(autorMeta, /Autor/);

    // 3. Recuperación de contraseña desde UI e ingreso con contraseña nueva
    await logout();
    srv.advanceClock(65 * 1000);
    await page.eval(`
      document.getElementById('local-recover-details').open = true;
      document.getElementById('local-recover-email').value = 'docente.externo@ucc.edu.co';
      document.getElementById('local-recover-request-form').requestSubmit();
      return true;
    `);
    await waitFor(() => srv.state.sentEmails.filter(m => m.to === 'docente.externo@ucc.edu.co' && /Recuperación/.test(m.subject)).length >= 1,
      'correo con código de recuperación emitido');
    const recCode = /\b(\d{6})\b/.exec(srv.state.sentEmails.filter(m => m.to === 'docente.externo@ucc.edu.co').pop().body)[1];

    await page.eval(`
      document.getElementById('local-recover-confirm-email').value = 'docente.externo@ucc.edu.co';
      document.getElementById('local-recover-code').value = ${JSON.stringify(recCode)};
      document.getElementById('local-recover-password').value = 'ClaveRecuperadaUCC_2026!';
      document.getElementById('local-recover-password-confirm').value = 'ClaveRecuperadaUCC_2026!';
      document.getElementById('local-recover-confirm-form').requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`document.getElementById('status').innerText.includes('Contraseña restablecida')`),
      'confirmación visible de contraseña restablecida');

    await page.eval(`
      document.getElementById('local-login-email').value = 'docente.externo@ucc.edu.co';
      document.getElementById('local-login-password').value = 'ClaveRecuperadaUCC_2026!';
      document.getElementById('local-login-form').requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`!document.getElementById('workspace').hidden && Boolean(document.body.dataset.siacReady === '1')`),
      'ingreso por contraseña recuperada');

    // 4. Superadmin modifica múltiples perfiles en Administración (agregar Gestor solo Asignación, luego retirar Autor)
    await logout();
    await loginViaGoogle('siac44fundadordemo@gmail.com');
    await page.eval(`document.querySelector('[data-tab="admin"]').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('tab-admin').hidden`), 'Administración para editar perfiles');
    await page.eval(`document.querySelector('[data-user-email="docente.externo@ucc.edu.co"] .btn-edit-user').click(); return true;`);
    await waitFor(() => page.eval(`!document.getElementById('admin-edit-panel').hidden`), 'panel editar usuario abierto');
    await page.eval(`
      document.getElementById('edit-add-grant').click();
      const row = document.querySelector('#edit-grants-host .grant-row:last-child');
      const roleSel = row.querySelector('.grant-role');
      roleSel.value = 'gestor_planeacion';
      roleSel.dispatchEvent(new Event('change', { bubbles: true }));
      row.querySelector('.grant-cap-review').checked = false;
      document.getElementById('admin-edit-form').requestSubmit();
      return true;
    `);
    await waitFor(() => page.eval(`document.querySelector('[data-user-email="docente.externo@ucc.edu.co"]').innerText.includes('Gestor de Planeación (Asignación)')`),
      'perfiles múltiples Autor + Gestor (Asignación) guardados');
  } finally {
    if (browser) await browser.close();
    await srv.close();
  }
});

test('El índice y el editor aprovechan el ancho de escritorio y se apilan en móvil', chromiumGate, async () => {
  await withReviewFixture(async ({ page, login, openAuthorTask }) => {
    await login('autor.ing@gmail.com');
    await openAuthorTask();
    const sizes = () => page.eval(`
      const index = document.querySelector('#report-space .index').getBoundingClientRect();
      const editor = document.querySelector('#report-space .editor').getBoundingClientRect();
      return { index: index.width, editor: editor.width, indexBottom: index.bottom, editorTop: editor.top,
        width: document.documentElement.scrollWidth, viewport: window.innerWidth };
    `);
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1920, height: 1000, deviceScaleFactor: 1, mobile: false,
    });
    const desktop = await sizes();
    assert.ok(desktop.index + desktop.editor > 1500);
    assert.ok(desktop.editor > desktop.index);
    assert.ok(desktop.width <= desktop.viewport);

    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
    });
    const mobile = await sizes();
    assert.ok(mobile.editorTop >= mobile.indexBottom);
    assert.ok(mobile.width <= mobile.viewport);
  });
});
