'use strict';

const assert = require('node:assert/strict');
const { constants, createHash, generateKeyPairSync, privateEncrypt, sign } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const files = ['GmailOidc.gs', 'GmailAuth.gs'].map(file => join(__dirname, '..', 'profiles', 'gmail', 'src', file));
const context = (overrides = {}) => {
  const sandbox = vm.createContext({
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      Charset: { UTF_8: 'UTF-8' },
      computeDigest(algorithm, input, charset) {
        assert.equal(algorithm, 'SHA_256');
        assert.equal(charset, 'UTF-8');
        return Array.from(createHash('sha256').update(input).digest(), byte => byte < 128 ? byte : byte - 256);
      },
    },
    ...overrides,
  });
  for (const file of files) if (existsSync(file)) vm.runInContext(readFileSync(file, 'utf8'), sandbox, { filename: file });
  return sandbox;
};

// Ephemeral synthetic key; only its public components are passed to the Apps Script VM.
const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'synthetic-kid', alg: 'RS256', use: 'sig' };
const jwks = { keys: [jwk] };
const header = { alg: 'RS256', kid: jwk.kid, typ: 'JWT' };
const start = 1795185600000;
const digest = input => createHash('sha256').update(input).digest('base64url');
const proof = digest('tab one');
const admissionCode = digest('synthetic admission one');
const rotatedCode = digest('rotated synthetic admission one');
const secondCode = digest('synthetic admission two');
const nonce = digest('synthetic nonce');
const config = {
  clientId: 'synthetic.apps.googleusercontent.com',
  clientSecret: 'synthetic-not-a-secret',
  redirectUri: 'https://script.google.com/macros/s/synthetic-deployment/exec',
};
const identity = { issuer: 'https://accounts.google.com', sub: '12340000001', email: 'sintetico@gmail.com' };
const claims = {
  iss: identity.issuer, sub: identity.sub, email: identity.email, email_verified: true,
  aud: config.clientId, nonce, iat: start / 1000 - 10, exp: start / 1000 + 600,
};
const tokenOptions = { clientId: config.clientId, nonce, now: start };
const encode = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
const compact = (head = header, payload = claims, key = pair.privateKey) => {
  const input = `${encode(head)}.${encode(payload)}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')}`;
};
const plain = value => JSON.parse(JSON.stringify(value));
const denied = { name: 'Error', message: 'GMAIL_AUTH_DENIED' };

test('signed token only: verifies real RS256 and refuses unsigned or altered claims', () => {
  const verify = context().siacGmailVerifyOidc_;
  assert.equal(typeof verify, 'function');
  const token = compact();
  assert.deepEqual(plain(verify(token, jwks, tokenOptions)), identity);
  assert.deepEqual(plain(verify(compact(header, { ...claims, iss: 'accounts.google.com' }), jwks, tokenOptions)), identity);
  const [head, , signature] = token.split('.');
  assert.throws(() => verify(`${head}.${encode({ ...claims, sub: 'changed' })}.${signature}`, jwks, tokenOptions), denied);
  assert.throws(() => verify(`${encode({ alg: 'none', kid: jwk.kid })}.${encode(claims)}.`, jwks, tokenOptions), denied);
  assert.throws(() => verify(token, jwks, null), denied);
});

test('strict JWT claims and key: validates identity and bounds the allowed JWK', () => {
  const verify = context().siacGmailVerifyOidc_;
  assert.equal(typeof verify, 'function');
  for (const change of [
    { iss: 'https://accounts.google.com/' }, { aud: 'another-client' },
    { aud: [config.clientId, 'not-trusted'], azp: config.clientId },
    { azp: 'another-client' }, { azp: null }, { exp: start / 1000 },
    { exp: `${claims.exp}` }, { exp: claims.iat }, { iat: start / 1000 + 61 },
    { iat: start / 1000 - 301 }, { iat: claims.iat + 0.5 }, { nonce: digest('other nonce') },
    { sub: '' }, { sub: 'a'.repeat(256) }, { sub: 'abc def' },
    { email_verified: 'true' }, { email_verified: false }, { email: 'x@workspace.example' },
    { email: 'x@gmail.com\n' }, { email: 'ñ@gmail.com' },
  ]) assert.throws(() => verify(compact(header, { ...claims, ...change }), jwks, tokenOptions), denied, JSON.stringify(change));
  assert.deepEqual(plain(verify(compact(header, { ...claims, aud: [config.clientId], azp: config.clientId }), jwks, tokenOptions)), identity);
  const token = compact();
  for (const keys of [
    [], [{ ...jwk, kid: 'other' }], [jwk, { ...jwk, kty: 'EC' }],
    [{ ...jwk, e: 'Aw' }], [{ ...jwk, n: `AA${jwk.n}` }], [{ ...jwk, n: encode('x'.repeat(513)) }],
    [{ ...jwk, n: encode('x'.repeat(255)) }], [{ ...jwk, use: 'enc' }], [{ ...jwk, alg: 'RS512' }],
    [{ ...jwk, key_ops: ['sign'] }], Array.from({ length: 33 }, (_, i) => ({ ...jwk, kid: `other-${i}` })).concat(jwk),
  ]) assert.throws(() => verify(token, { keys }, tokenOptions), denied);
});

test('JWT rejects duplicate members, key overrides, noncanonical base64url and non-ASCII encoding', () => {
  const verify = context().siacGmailVerifyOidc_;
  assert.equal(typeof verify, 'function');
  for (const head of [
    '{"alg":"RS256","kid":"other","\\u006bid":"synthetic-kid"}',
    { ...header, crit: ['synthetic'] }, { ...header, jku: 'https://synthetic.invalid' },
  ]) assert.throws(() => verify(compact(head), jwks, tokenOptions), denied);
  assert.throws(() => verify(compact(header, `{"exp":0,${JSON.stringify(claims).slice(1)}`), jwks, tokenOptions), denied);
  assert.throws(() => verify(compact(header, { ...claims, extra: 'ñ' }), jwks, tokenOptions), denied);
  const token = compact();
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const alias = token.slice(0, -1) + alphabet[alphabet.indexOf(token.at(-1)) ^ 1];
  assert.deepEqual(Buffer.from(alias.split('.')[2], 'base64url'), Buffer.from(token.split('.')[2], 'base64url'));
  for (const malformed of [alias, `${token}=`, `${token}\n`, `é${token}`, `${token}${'A'.repeat(16000)}`]) {
    assert.throws(() => verify(malformed, jwks, tokenOptions), denied);
  }
});

test('RS256 denies incorrect EMSA padding, DigestInfo and signature width', () => {
  const verify = context().siacGmailVerifyOidc_;
  assert.equal(typeof verify, 'function');
  const token = compact();
  const input = token.slice(0, token.lastIndexOf('.'));
  const block = Buffer.concat([
    Buffer.from([0, 1]), Buffer.alloc(202, 0xff), Buffer.from('003031300d060960864801650304020105000420', 'hex'),
    createHash('sha256').update(input).digest(),
  ]);
  const rawSign = bytes => privateEncrypt({ key: pair.privateKey, padding: constants.RSA_NO_PADDING }, bytes).toString('base64url');
  assert.equal(rawSign(block), token.split('.')[2], 'independent Node signature reproduces the complete block');
  for (const [position, value] of [[10, 0xfe], [204, 0xff], [205, 0x31], [222, 0x05]]) {
    const malformed = Buffer.from(block);
    malformed[position] = value;
    assert.throws(() => verify(`${input}.${rawSign(malformed)}`, jwks, tokenOptions), denied);
  }
  const signature = Buffer.from(token.split('.')[2], 'base64url');
  assert.throws(() => verify(`${input}.${Buffer.concat([Buffer.from([0]), signature]).toString('base64url')}`, jwks, tokenOptions), denied);
  assert.throws(() => verify(`${input}.${jwk.n}`, jwks, tokenOptions), denied);
  assert.throws(() => context({ BigInt: undefined }).siacGmailVerifyOidc_(token, jwks, tokenOptions), denied);
  assert.throws(() => context({ Utilities: undefined }).siacGmailVerifyOidc_(token, jwks, tokenOptions), denied);
});

function harness(opts = {}) {
  const create = context(opts.runtime).siacGmailAuth_;
  assert.equal(typeof create, 'function');
  let at = start, locked = false, seq = 0, nonceForToken;
  let current = { id: 'principal-synthetic', epoch: 3, active: true, role: 'demo' };
  const records = new Map(), calls = [], observed = [], admissions = [];
  const expected = { id: current.id, email: identity.email, expiresAt: opts.admissionExpiry ?? start + 3600000 };
  const admissionByHash = new Map([
    [digest(admissionCode), expected],
    [digest(secondCode), { id: 'second-synthetic', email: 'segundo@gmail.com', expiresAt: start + 3600000 }],
  ]);
  const store = {
    get(key) {
      assert.ok(locked, 'read requires lock');
      const row = records.get(key);
      // Deliberately return expired records: the auth code must reject them itself.
      return row ? plain(row.value) : null;
    },
    set(key, value, expiresAt) {
      assert.ok(locked, 'write requires lock');
      assert.ok(Number.isSafeInteger(expiresAt) && expiresAt > at);
      records.set(key, { value: plain(value), expiresAt });
    },
    remove(key) {
      assert.ok(locked, 'remove requires lock');
      records.delete(key);
    },
  };
  const transaction = work => {
    assert.equal(locked, false, 'session(store) must not recursively take lock');
    locked = true;
    try { return work(store); } finally { locked = false; }
  };
  const deps = {
    config: { ...config, ...opts.config }, now: () => at, digest, transaction,
    random(purpose) {
      opts.duringRandom?.(purpose);
      return digest(`fixture-only ${purpose} ${++seq}`);
    },
    admission(s, codeHash) {
      assert.equal(s, store);
      assert.ok(locked, 'admission must share the registry lock');
      admissions.push(codeHash);
      opts.duringAdmission?.(admissions.length);
      // Deliberately allow an expired result from the adapter: auth checks it too.
      return admissionByHash.get(codeHash) ?? null;
    },
    fetch(url, options) {
      assert.equal(locked, false, 'network must not hold ScriptLock');
      calls.push({ url, options });
      const isToken = url === 'https://oauth2.googleapis.com/token';
      opts.duringFetch?.(isToken);
      const body = isToken
        ? JSON.stringify({ id_token: opts.token ?? compact(header, { ...claims, ...opts.claims, nonce: nonceForToken }), access_token: 'never-persist' })
        : JSON.stringify(opts.jwks ?? jwks);
      const text = (isToken ? opts.tokenBody : opts.jwksBody) ?? body;
      return {
        getResponseCode: () => (isToken ? opts.tokenStatus : opts.jwksStatus) ?? 200,
        getContent: () => Array.from(Buffer.from(text)),
        getContentText: encoding => { assert.equal(encoding, 'UTF-8'); return text; },
      };
    },
    observe(s, p) {
      assert.equal(s, store);
      assert.ok(locked);
      observed.push(plain(p));
      opts.duringObserve?.();
      return current?.active ? current : null;
    },
    principal(s, id) {
      assert.equal(s, store);
      assert.ok(locked);
      opts.duringPrincipal?.();
      return current?.id === id ? current : null;
    },
  };
  const auth = create(deps);
  const begin = (code = admissionCode) => {
    const attempt = auth.begin({ challenge: digest(proof), admissionCode: code });
    const url = new URL(attempt.authorizationUrl);
    nonceForToken = url.searchParams.get('nonce');
    return { attempt, url, state: url.searchParams.get('state') };
  };
  const finish = () => {
    const { state } = begin();
    return auth.callback({ state, code: 'synthetic-code/+&' });
  };
  return {
    auth, begin, finish, calls, observed, admissions, records, transaction, expected, newAuth: () => create(deps),
    advance: ms => { at += ms; },
    setPrincipal: p => { current = p; },
    setAdmission: (code, row) => { admissionByHash.set(digest(code), row); },
    rotate: () => {
      admissionByHash.delete(digest(admissionCode));
      admissionByHash.set(digest(rotatedCode), expected);
    },
  };
}

test('one-use tab handoff: requires original proof, attempt and ticket before minting a session', () => {
  const h = harness();
  const { attempt, state } = h.begin();
  const ticket = h.auth.callback({ state, code: 'synthetic-code/+&' });
  assert.deepEqual(Object.keys(ticket).sort(), ['attemptId', 'handoff']);
  assert.equal(ticket.attemptId, attempt.attemptId);
  const redemption = { ...ticket, proof };
  for (const override of [{ proof: digest('other tab') }, { handoff: digest('wrong ticket') }, { attemptId: digest('different attempt') }]) {
    assert.throws(() => h.auth.redeem({ ...redemption, ...override }), denied);
  }
  const result = h.auth.redeem(redemption);
  assert.deepEqual(Object.keys(result).sort(), ['expiresAt', 'session']);
  assert.match(result.session, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(result.expiresAt, start + 1800000);
  assert.equal(h.auth.session(result.session).id, 'principal-synthetic');
  assert.equal(h.transaction(store => h.auth.session(result.session, store)).epoch, 3);
  assert.throws(() => h.auth.redeem(redemption), denied);
  assert.throws(() => h.auth.callback({ state, code: 'synthetic-code/+&' }), denied);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.observed, [identity]);
  const stored = JSON.stringify([...h.records]);
  for (const secret of [result.session, ticket.handoff, proof, 'never-persist', 'synthetic-code', identity.email]) {
    assert.ok(!stored.includes(secret), `${secret} must not be stored`);
  }
});

test('OAuth is backchannel-only, with fixed TLS endpoints, exact redirect and server PKCE', () => {
  const h = harness();
  const { url, state } = h.begin();
  const attemptStored = JSON.stringify([...h.records]);
  assert.ok(attemptStored.includes(digest(admissionCode)));
  assert.ok(attemptStored.includes(h.expected.id));
  assert.ok(attemptStored.includes(h.expected.email));
  assert.ok(!attemptStored.includes(admissionCode));
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(url.searchParams.get('scope'), 'openid email');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('redirect_uri'), config.redirectUri);
  assert.equal(url.searchParams.get('client_id'), config.clientId);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.notEqual(url.searchParams.get('code_challenge'), digest(proof));
  assert.notEqual(url.searchParams.get('nonce'), state);
  const code = 'test/+&';
  h.auth.callback({ state, code, id_token: 'never-used' });
  assert.deepEqual(h.calls.map(c => c.url), ['https://oauth2.googleapis.com/token', 'https://www.googleapis.com/oauth2/v3/certs']);
  for (const c of h.calls) {
    assert.equal(c.options.followRedirects, false);
    assert.equal(c.options.validateHttpsCertificates, true);
  }
  const request = h.calls[0].options;
  const form = new URLSearchParams(request.payload);
  assert.equal(request.method, 'post');
  assert.equal(request.contentType, 'application/x-www-form-urlencoded');
  assert.equal(form.get('grant_type'), 'authorization_code');
  assert.equal(form.get('client_id'), config.clientId);
  assert.equal(form.get('client_secret'), config.clientSecret);
  assert.equal(form.get('redirect_uri'), config.redirectUri);
  assert.equal(form.get('code'), code);
  assert.equal(digest(form.get('code_verifier')), url.searchParams.get('code_challenge'));
  assert.ok(!String(url).includes(config.clientSecret));
  for (const value of [admissionCode, digest(admissionCode), h.expected.id, h.expected.email]) {
    assert.ok(!String(url).includes(value));
    assert.ok(!JSON.stringify(h.calls).includes(value));
  }
  assert.throws(() => harness({ config: { redirectUri: `${config.redirectUri}?extra=x` } }).begin(), denied);
  assert.throws(() => harness({ config: { clientSecret: '' } }).begin(), denied);
});

test('a claimed state cannot reenter during OAuth fetch or retry after an upstream failure', () => {
  let state, h;
  h = harness({
    tokenStatus: 302,
    duringFetch() { assert.throws(() => h.auth.callback({ state, code: 'synthetic-code' }), denied); },
  });
  ({ state } = h.begin());
  assert.throws(() => h.auth.callback({ state, code: 'synthetic-code' }), denied);
  assert.throws(() => h.auth.callback({ state, code: 'synthetic-code' }), denied);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.observed, []);
});

test('invalid backchannel data cannot reach the registry or create a handoff', () => {
  for (const options of [
    { tokenBody: '{"access_token":"not-id-token"}' }, { tokenBody: ' '.repeat(70000) },
    { token: compact() }, { jwksStatus: 302 }, { jwksBody: ' '.repeat(70000) }, { jwks: { keys: [] } },
  ]) {
    const h = harness(options);
    assert.throws(() => h.finish(), denied);
    assert.deepEqual(h.observed, []);
  }
  const browser = harness({ tokenBody: '{}' });
  const { state, url } = browser.begin();
  assert.throws(() => browser.auth.callback({
    state, code: 'synthetic-code', id_token: compact(header, { ...claims, nonce: url.searchParams.get('nonce') }),
  }), denied);
  assert.deepEqual(browser.observed, []);
});

test('an unenrolled or inactive identity gets an indistinguishable callback and no functional session', () => {
  for (const principal of [null, { id: 'paused', epoch: 3, active: false }]) {
    const h = harness();
    h.setPrincipal(principal);
    const ticket = h.finish();
    assert.deepEqual(Object.keys(ticket).sort(), ['attemptId', 'handoff']);
    assert.match(ticket.handoff, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(h.observed, [identity]);
    h.setPrincipal({ id: 'new-enrollment', epoch: 4, active: true });
    assert.throws(() => h.auth.redeem({ ...ticket, proof }), denied);
    assert.throws(() => h.auth.redeem({ ...ticket, proof }), denied);
  }
});

test('revocation denies same opaque session, restoration requires a new epoch, logout removes session', () => {
  const h = harness();
  const redeem = () => h.auth.redeem({ ...h.finish(), proof });
  const { session } = redeem();
  h.setPrincipal({ id: 'principal-synthetic', epoch: 3, active: false });
  assert.equal(h.auth.session(session), null);
  h.setPrincipal({ id: 'principal-synthetic', epoch: 4, active: true });
  assert.equal(h.auth.session(session), null);
  const ticket = h.finish();
  h.setPrincipal({ id: 'principal-synthetic', epoch: 5, active: true });
  assert.throws(() => h.auth.redeem({ ...ticket, proof }), denied);
  const fresh = redeem();
  assert.equal(h.auth.session(fresh.session).epoch, 5);
  h.auth.logout(fresh.session);
  h.auth.logout(fresh.session);
  assert.equal(h.auth.session(fresh.session), null);
});

test('attempt, handoff and session reject exact expiry, including expiry while fetching', () => {
  const attempt = harness();
  const { state } = attempt.begin();
  attempt.advance(300000);
  assert.throws(() => attempt.auth.callback({ state, code: 'synthetic-code' }), denied);
  assert.equal(attempt.calls.length, 0);
  const late = harness({ duringFetch: () => late.advance(150000) });
  assert.throws(() => late.finish(), denied);
  assert.deepEqual(late.observed, []);
  const handoff = harness();
  const ticket = handoff.finish();
  handoff.advance(120000);
  assert.throws(() => handoff.auth.redeem({ ...ticket, proof }), denied);
  const session = harness();
  const issued = session.auth.redeem({ ...session.finish(), proof });
  session.advance(1799999);
  assert.ok(session.auth.session(issued.session));
  session.advance(1);
  assert.equal(session.auth.session(issued.session), null);
});

test('anonymous, malformed and unregistered admission do not consume participant budget', () => {
  const h = harness();
  const challenge = digest(proof);
  assert.throws(() => h.auth.begin({ challenge }), denied);
  for (const bad of [null, 13, `${challenge}=`, `${challenge}\n`, 'B'.repeat(43)]) {
    assert.throws(() => h.auth.begin({ challenge: bad, admissionCode }), denied);
    assert.throws(() => h.auth.begin({ challenge, admissionCode: bad }), denied);
  }
  assert.deepEqual(h.admissions, [], 'malformed credentials do not need a registry lookup');
  const unknown = digest('unknown synthetic admission');
  for (let i = 0; i < 4; i++) assert.throws(() => h.begin(unknown), denied);
  assert.deepEqual(h.admissions, Array(4).fill(digest(unknown)));
  h.setAdmission(admissionCode, { ...h.expected, email: 'NotCanonical@gmail.com' });
  assert.throws(() => h.begin(), denied);
  assert.equal(h.records.size, 0);
  assert.equal(h.calls.length, 0);
  h.setAdmission(admissionCode, h.expected);
  for (let i = 0; i < 3; i++) assert.ok(h.begin().attempt.attemptId);
  assert.throws(() => h.begin(), denied);
});

test('rolling budget is isolated by stable participant across auth instances and code rotation', () => {
  const h = harness();
  for (let i = 0; i < 3; i++) h.begin();
  assert.throws(() => h.newAuth().begin({ challenge: digest(proof), admissionCode }), denied);
  h.rotate();
  assert.throws(() => h.begin(), denied);
  assert.throws(() => h.begin(rotatedCode), denied, 'rotation must not reset the same participant budget');
  for (let i = 0; i < 3; i++) assert.ok(h.begin(secondCode).attempt.attemptId);
  assert.throws(() => h.begin(secondCode), denied);
  h.advance(299999);
  assert.throws(() => h.begin(rotatedCode), denied);
  h.advance(1);
  assert.throws(() => h.begin(), denied, 'rotated-out code stays invalid in a fresh window');
  for (let i = 0; i < 3; i++) assert.ok(h.begin(rotatedCode).attempt.attemptId);
  assert.throws(() => h.begin(rotatedCode), denied);
  assert.equal(h.calls.length, 0);
});

test('callback rejects rotated or reassigned admission before the token exchange', () => {
  for (const change of [
    h => h.rotate(),
    h => h.setAdmission(admissionCode, { ...h.expected, id: 'changed-principal' }),
    h => h.setAdmission(admissionCode, { ...h.expected, email: 'changed@gmail.com' }),
  ]) {
    const h = harness();
    const { state } = h.begin();
    change(h);
    assert.throws(() => h.auth.callback({ state, code: 'synthetic-code' }), denied);
    assert.deepEqual(h.observed, []);
    assert.deepEqual(h.calls, []);
    h.setAdmission(admissionCode, h.expected);
    assert.throws(() => h.auth.callback({ state, code: 'synthetic-code' }), denied, 'rejected claim cannot be replayed');
  }
});

test('callback revalidates admission after OAuth I/O, before observing', () => {
  const h = harness({ duringFetch(isToken) { if (!isToken) h.rotate(); } });
  assert.throws(() => h.finish(), denied);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.observed, []);
});

test('a signed identity with a different verified email cannot reach observe', () => {
  const h = harness({ claims: { email: 'otro@gmail.com' } });
  assert.throws(() => h.finish(), denied);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.observed, []);
});

test('an active but different principal returned by observe cannot redeem a session', () => {
  const h = harness();
  h.setPrincipal({ id: 'different-linked-principal', epoch: 3, active: true });
  const ticket = h.finish();
  assert.deepEqual(Object.keys(ticket).sort(), ['attemptId', 'handoff']);
  assert.deepEqual(h.observed, [identity]);
  assert.throws(() => h.auth.redeem({ ...ticket, proof }), denied);
});

test('redeem revalidates the admission binding after callback and consumes a revoked ticket', () => {
  for (const change of [
    h => h.rotate(),
    h => h.setAdmission(admissionCode, { ...h.expected, id: 'changed-principal' }),
    h => h.setAdmission(admissionCode, { ...h.expected, email: 'changed@gmail.com' }),
  ]) {
    const h = harness();
    const ticket = h.finish();
    change(h);
    assert.throws(() => h.auth.redeem({ ...ticket, proof }), denied);
    h.setAdmission(admissionCode, h.expected);
    assert.throws(() => h.auth.redeem({ ...ticket, proof }), denied);
  }
});

test('begin denies noncanonical expiry or admission at its exact expiry without charging quota', () => {
  const h = harness();
  for (const expiresAt of [undefined, null, `${start + 10}`, start + 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1, start - 1, start]) {
    h.setAdmission(admissionCode, { ...h.expected, expiresAt });
    assert.throws(() => h.begin(), denied);
  }
  assert.equal(h.records.size, 0);
  assert.equal(h.calls.length, 0);
});

test('begin cannot write state after admission reaches expiry during PKCE preparation', () => {
  const h = harness({ admissionExpiry: start + 1, duringRandom(purpose) { if (purpose === 'pkce') h.advance(1); } });
  assert.throws(() => h.begin(), denied);
  assert.equal([...h.records.keys()].some(key => key.startsWith('gmail:auth:state:')), false);
});

test('callback denies admission expiring at the exact end of its locked lookup', () => {
  for (const lookup of [2, 3]) {
    const h = harness({
      admissionExpiry: start + 1,
      duringAdmission(count) { if (count === lookup) h.advance(1); },
    });
    assert.throws(() => h.finish(), denied);
    assert.equal(h.calls.length, lookup === 2 ? 0 : 2);
    assert.deepEqual(h.observed, []);
  }
});

test('callback issues no ticket if admission expires during identity observation', () => {
  const h = harness({ admissionExpiry: start + 1, duringObserve() { h.advance(1); } });
  const { state } = h.begin();
  const callback = () => h.auth.callback({ state, code: 'synthetic-code' });
  assert.throws(callback, denied);
  assert.deepEqual(h.observed, [identity]);
  assert.equal([...h.records.keys()].some(key => key.startsWith('gmail:auth:handoff:')), false);
  h.setAdmission(admissionCode, { ...h.expected, expiresAt: start + 60000 });
  assert.throws(callback, denied);
  assert.equal(h.calls.length, 2);
});

test('redeem consumes the ticket but issues no session when admission expires during principal lookup', () => {
  const h = harness({ admissionExpiry: start + 1, duringPrincipal() { h.advance(1); } });
  const ticket = h.finish();
  const redeem = () => h.auth.redeem({ ...ticket, proof });
  assert.throws(redeem, denied);
  assert.equal([...h.records.keys()].some(key => key.startsWith('gmail:auth:session:')), false);
  h.setAdmission(admissionCode, { ...h.expected, expiresAt: start + 60000 });
  assert.throws(redeem, denied);
});

test('redeem may issue a session on the final millisecond before admission expires', () => {
  const h = harness({ admissionExpiry: start + 2, duringPrincipal() { h.advance(1); } });
  const issued = h.auth.redeem({ ...h.finish(), proof });
  assert.equal(issued.expiresAt, start + 1 + 1800000);
  assert.equal(h.auth.session(issued.session).id, h.expected.id);
});

test('without the GAS cryptographic primitives the profile does not start authorization', () => {
  for (const runtime of [{ BigInt: undefined }, { Utilities: undefined }]) {
    const h = harness({ runtime });
    assert.throws(() => h.begin(), denied);
    assert.equal(h.records.size, 0);
    assert.equal(h.calls.length, 0);
  }
});
