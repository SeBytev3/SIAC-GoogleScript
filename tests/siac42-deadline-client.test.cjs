const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { pathToFileURL } = require('node:url');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');

test('el perfil 4.2 incorpora los formularios de plazo en ambas vistas sin cambiar el original', () => {
  const { transformDeadlineClient } = require('../profiles/gmail42/integration/deadline-client.cjs');
  const original = fs.readFileSync(path.join(__dirname, '../profiles/gmail/src/GmailClient.html'), 'utf8');
  const next = transformDeadlineClient(original.replace(/\r\n/g, '\n'));
  assert.match(next, /siac42RenderPlanningDeadlines\(ctx, host\)/);
  assert.match(next, /siac42RenderSectionDeadlines\(ctx, area, flow, section\)/);
  assert.match(next, /'siac42DeadlineRequest'/);
  assert.match(next, /'siac42DeadlineDecide'/);
  assert.ok(!original.includes('siac42DeadlineRequest'));
  assert.doesNotThrow(() => new vm.Script(next.replace(/^\s*<script>\s*|\s*<\/script>\s*$/g, '')));
  assert.throws(() => transformDeadlineClient(next), /ya contiene/i);
});

test('Chromium: solicita y decide una ampliación desde formularios distintos', {
  skip: !process.env.SIAC4_CHROMIUM,
}, async () => {
  const { transformDeadlineClient } = require('../profiles/gmail42/integration/deadline-client.cjs');
  const root = await mkdtemp(path.join(tmpdir(), 'siac42-deadlines-'));
  const client = transformDeadlineClient(fs.readFileSync(path.join(__dirname, '../profiles/gmail/src/GmailClient.html'), 'utf8').replace(/\r\n/g, '\n'));
  const page = fs.readFileSync(path.join(__dirname, '../profiles/gmail/src/GmailIndex.html'), 'utf8');
  const prior = fs.readFileSync(path.join(__dirname, 'siac41-gmail-client.test.cjs'), 'utf8');
  const fixture = prior.slice(prior.indexOf('function fixture() {'), prior.indexOf('async function browserCase('));
  assert.match(fixture, /^function fixture\(\) \{/);
  const augmented = fixture.replace('    createProgram: () => ({ id:', `    siac42DeadlineGet: params => ({...params, revision:8, assignmentId:'asg', dueDate:'2026-11-27',
        requests: deadlineRequests}),
    siac42DeadlineRequest: params => { deadlineRequests=[{requestId:'req',status:'pending',actionable:true,
      originalDueDate:params.expectedDueDate,newDueDate:params.newDueDate,justification:params.justification}]; return {ok:true}; },
    siac42DeadlineInbox: () => ({items:deadlineRequests.map(item=>({...item,programId:'p',reportId:'r',
      editionId:'draft',sectionId:'a',reportLabel:'Informe de prueba',sectionLabel:'Sección A'}))}),
    siac42DeadlineDecide: params => ({}),
    createProgram: () => ({ id:`).replace('  let authorizationUrl', '  let deadlineRequests = [];\\n  let authorizationUrl'.replace('\\n', '\n'));
  assert.match(augmented, /siac42DeadlineDecide:/);
  const script = `<script>const h=(${augmented})();</script>`;
  const run = `<script>window.addEventListener('load',async()=>{try {
    const {enter,open,wait,insist,request}=h;
    const find = text => [...document.querySelectorAll('button')].find(n=>n.textContent===text);
    await enter(); await open('r');
    find('Consultar plazos de la sección').click();
    await wait(()=>find('Enviar solicitud'),'missing deadline form');
    const form=find('Enviar solicitud').form;
    form.elements.newDueDate.value='2026-12-01';
    form.elements.justification.value='Prórroga de prueba.';
    form.requestSubmit();
    await wait(()=>request('siac42DeadlineRequest')&&find('Consultar plazos de la sección'),'request not sent');
    insist(request('siac42DeadlineRequest')[1].expectedDueDate==='2026-11-27','lost original date');
    find('Ver avisos pendientes').click();
    await wait(()=>find('Abrir solicitud'),'planning notice missing');
    insist([...document.querySelectorAll('button')].filter(button=>button.textContent==='Abrir solicitud').length===1,'duplicate notice');
    find('Abrir solicitud').click();
    await wait(()=>find('Registrar decisión'),'planning did not see request');
    const decision=find('Registrar decisión').form;
    decision.elements.decision.value='reject';
    decision.requestSubmit();
    await wait(()=>request('siac42DeadlineDecide'),'decision not sent');
    const data=request('siac42DeadlineDecide')[1];
    insist(data.decision==='reject'&&data.requestId==='req'&&data.expectedAssignmentId==='asg','incorrect decision context');
    document.documentElement.dataset.result='passed';
  }catch(e){document.documentElement.dataset.result=String(e.message||e);}});</script>`;
  try {
    const file = path.join(root, 'deadline.html');
    await writeFile(file, page.replace(/<\?!=\s*siacGmailIncludeClient_\(\);?\s*\?>/, () => script + client + run));
    const { stdout } = await promisify(execFile)(process.env.SIAC4_CHROMIUM, [
      '--headless', '--disable-background-networking', '--disable-extensions', '--no-first-run',
      '--host-resolver-rules=MAP * ~NOTFOUND', `--user-data-dir=${path.join(root, 'profile')}`,
      '--virtual-time-budget=9000', '--dump-dom', pathToFileURL(file).href,
    ], { timeout: 30000 });
    assert.equal(/data-result="([^"]*)"/.exec(stdout)?.[1], 'passed');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
