'use strict';

const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = name => readFileSync(path.join(__dirname, '..', name), 'utf8');
const client = source('profiles/gmail43/src/Siac43Client.html');
const domain = source('profiles/gmail43/src/Siac43Domain.gs');

function element() {
  return {
    hidden: true,
    style: {},
    children: [],
    addEventListener(name, fn) { this[name] = fn; },
    append(...children) { this.children.push(...children); },
    appendChild(child) { this.children.push(child); },
    replaceChildren(...children) { this.children = children; },
    removeAttribute(name) { delete this[name]; },
    setAttribute(name, value) { this[name] = value; },
  };
}

function setupGoogleLogin(blocked) {
  const elements = new Map();
  const $ = id => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  let finishBegin;
  const begin = new Promise(resolve => { finishBegin = resolve; });
  const popup = { document: { title: '', body: element(), createElement: element }, location: {} };
  const window = { open: () => blocked ? null : popup, addEventListener() {} };
  const context = { $, window, document: { head: element(), createElement: element }, session: null,
    authBusy: false, authAttempt: null, authGen: 0, setStatus() {}, clearAttempt() {},
    bridge: () => begin, crypto: webcrypto, TextEncoder, opaque: () => 'A'.repeat(43),
    oauthLink: url => url, oauthEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
    value32: () => true, setTimeout() {}, URL };
  const start = client.indexOf("  $('google-signin-btn').addEventListener('click'");
  const end = client.indexOf("  $('handoff-fallback-form').addEventListener('submit'", start);
  const helper = client.indexOf('  function prepareGooglePopup(');
  vm.runInNewContext(client.slice(helper === -1 ? start : helper, end), context);
  return { $, popup, finishBegin, signIn: () => $('google-signin-btn').click() };
}

test('Google muestra el nombre del SIAC antes de que responda Apps Script', async () => {
  const { popup, signIn, finishBegin } = setupGoogleLogin(false);
  const pending = signIn();
  assert.match(popup.document.title, /SIAC/);
  assert.match(popup.document.body.children[0].textContent, /SIAC/);
  finishBegin({ authorizationUrl: 'https://accounts.google.com/oauth', attemptId: 'A'.repeat(43) });
  await pending;
  assert.equal(popup.location.href, 'https://accounts.google.com/oauth');
});

test('Google deja un enlace directo cuando el navegador bloquea la ventana', async () => {
  const { $, signIn, finishBegin } = setupGoogleLogin(true);
  const pending = signIn();
  finishBegin({ authorizationUrl: 'https://accounts.google.com/oauth', attemptId: 'A'.repeat(43) });
  await pending;
  assert.equal($('google-open-link').hidden, false);
  assert.equal($('google-open-link').href, 'https://accounts.google.com/oauth');
});

test('los permisos antiguos conservan su referencia y dan las capacidades del perfil actual', () => {
  const context = vm.createContext({});
  vm.runInContext(source('profiles/gmail42/src/Siac42Planning.gs'), context);
  vm.runInContext(domain, context);
  const project = grant => JSON.parse(JSON.stringify(context.siac44GrantDto_(grant, value => value)));
  const examples = [
    [{ role: 'admin' }, { role: 'gestor_planeacion' }],
    [{ role: 'owner_admin' }, { role: 'superadministrador' }],
    [{ role: 'superadmin_delegado' }, { role: 'superadministrador' }],
    [{ role: 'reviewer', programId: 'p', reportId: 'i' },
      { role: 'gestor_planeacion', programId: 'p', reportId: 'i', capabilities: ['review'] }],
    [{ role: 'approver', programId: 'p' },
      { role: 'gestor_planeacion', programId: 'p', capabilities: ['approve'] }],
    [{ role: 'coordination', programId: 'p' },
      { role: 'gestor_planeacion', programId: 'p', capabilities: ['coordinate'] }],
    [{ role: 'reader', programId: 'p' }, { role: 'consultor', programId: 'p', capabilities: ['approved'] }],
    [{ role: 'author', programId: 'p', reportId: 'i', sectionId: 's' },
      { role: 'autor', programId: 'p', reportId: 'i', sectionId: 's', capabilities: ['assigned'] }],
  ];
  for (const [existing, expected] of examples) {
    assert.deepEqual(project(existing), expected);
    const restored = JSON.parse(JSON.stringify(context.siac44RegistryGrant_(expected, [existing])));
    assert.deepEqual(restored, existing);
  }
  const globalReview = { role: 'gestor_planeacion', capabilities: ['review'] };
  assert.deepEqual(context.siac44RegistryGrant_(globalReview, []), globalReview);
  const existingGrants = examples.slice(3).map(([grant]) => grant);
  const person = { status: 'bound', active: true, grants: existingGrants };
  const user = context.siac43SanitizePrincipalDto_(person, value => value);
  assert.equal(user.isAdmin, true);
  assert.equal(user.cumulativeProfiles.join(','), 'consultor,autor,gestor_planeacion');
  assert.equal(context.siac44HasCap_(person, 'users'), true);
  assert.equal(context.siac44HasCap_(person, 'review'), true);
  assert.equal(context.siac44HasCap_({ ...person, active: false }, 'users'), false);
  assert.equal(context.siac44HasCap_({ ...person, grants: [{ role: 'autor' }] }, 'users'), false);
  const delegatedGrants = [{ role: 'superadmin_delegado' }];
  const delegated = { ...person, id: 'delegado', grants: delegatedGrants };
  assert.equal(context.siac44RegistryGrant_({ role: 'superadministrador' }, []).role, 'superadmin_delegado');
  assert.equal(context.siac44HasCap_(delegated, 'users'), true);
  assert.equal(context.siac43IsOwnerAdmin_(delegated, { ownerAdminId: 'titular' }), false);
});

test('Google confirma la recepción y cierra la ventana emergente antes de cargar el espacio', async () => {
  const actions = [];
  const node = { disabled: false };
  const attemptId = 'A'.repeat(43);
  const context = {
    authAttempt: {
      id: attemptId, proof: 'proof', gen: 1,
      popup: { close() { actions.push('close'); } },
      channel: { postMessage(message) { actions.push(message.type + ':' + message.attemptId); } },
    },
    authGen: 1, authBusy: false, session: null,
    $: () => node,
    clearAttempt() { actions.push('cleanup'); },
    setStatus() {},
    bridge: async () => {
      actions.push('redeem');
      return { session: 'session', expiresAt: 1 };
    },
    startEstablishedSession: async () => { actions.push('workspace'); },
  };
  vm.runInNewContext(client.slice(client.indexOf('  async function completeHandoff('),
    client.indexOf('  function prepareGooglePopup(')), context);
  await context.completeHandoff(context.authAttempt, 'handoff');
  assert.deepEqual(actions, ['siac-handoff-received:' + attemptId, 'close', 'cleanup', 'redeem', 'workspace']);
});
