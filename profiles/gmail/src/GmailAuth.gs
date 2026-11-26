function siacGmailAuth_(deps) {
  const attemptMs = 5 * 60 * 1000;
  const handoffMs = 2 * 60 * 1000;
  const sessionMs = 30 * 60 * 1000;
  const attemptLimit = 3;
  const authorizeUrl = 'https://accounts.google.com/o/oauth2/v2/auth';
  const tokenUrl = 'https://oauth2.googleapis.com/token';
  const jwksUrl = 'https://www.googleapis.com/oauth2/v3/certs';
  const form = fields => Object.keys(fields).map(key => `${key}=${encodeURIComponent(fields[key])}`).join('&');
  const depsValid = deps && ['now', 'random', 'digest', 'transaction', 'fetch', 'admission', 'observe', 'principal']
    .every(key => typeof deps[key] === 'function');
  const { clientId, clientSecret, redirectUri } = (deps && deps.config) || {};
  function requireConfig() {
    if (!depsValid || !siacGmailOidcReady_() || !siacGmailAscii_(clientId, 256) || !siacGmailAscii_(clientSecret, 256) ||
        !siacGmailAscii_(redirectUri, 512) ||
        !/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(redirectUri)) siacGmailDeny_();
  }
  function checked32(value) {
    if (!siacGmailValue32_(value)) siacGmailDeny_();
    return value;
  }
  function now() {
    const value = deps.now();
    if (!siacGmailClock_(value)) siacGmailDeny_();
    return value;
  }
  const hash = value => checked32(deps.digest(value));
  // The runtime supplies HMAC-separated, unique values with an out-of-code secret.
  const mint = purpose => checked32(deps.random(purpose));
  const keyFor = (kind, value) => `gmail:auth:${kind}:${hash(value)}`;
  const active = p => p && p.active === true && siacGmailAscii_(p.id, 255) &&
    Number.isSafeInteger(p.epoch) && p.epoch >= 0;

  // Adapter contract: transaction is synchronous and exclusive via the same ScriptLock
  // as registry changes. Mutations are durable before unlock; serious failures throw.
  // The store must preserve live entries (including quota) and prune expired records
  // by expiresAt. An evictable best-effort cache alone cannot enforce this quota.
  // The runtime separately caps the admission roster and the number of live records.
  function putNew(store, key, row, lifetime, validUntil) {
    const previous = store.get(key);
    // Sample after synchronous reads/crypto, immediately before writing. The
    // same instant bounds both the source artifact and the admission.
    const at = now();
    if (at >= validUntil) return null;
    if (previous && (!siacGmailClock_(previous.expiresAt) || previous.expiresAt > at)) siacGmailDeny_();
    const expiresAt = at + lifetime;
    store.set(key, { ...row, expiresAt }, expiresAt);
    return expiresAt;
  }
  function live(store, key, at) {
    const row = store.get(key);
    return row && siacGmailClock_(row.expiresAt) && at < row.expiresAt ? row : null;
  }
  function resolveAdmission(store, admissionHash) {
    if (!siacGmailValue32_(admissionHash)) return null;
    // Read-only lookup by hash under the shared lock. The adapter returns null
    // or { id, email, expiresAt } with expiry in integer Unix milliseconds.
    const entry = deps.admission(store, admissionHash);
    if (!siacGmailRecord_(entry)) return null;
    const { id, email, expiresAt } = entry;
    const canonicalEmail = siacGmailCanonicalEmail_(email);
    if (!siacGmailAscii_(id, 255) || !canonicalEmail || email !== canonicalEmail ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= now()) return null;
    return { id, email, expiresAt };
  }
  function boundAdmissionExpiry(store, { admissionHash, expectedId, expectedEmail }) {
    const entry = resolveAdmission(store, admissionHash);
    return entry && entry.id === expectedId && entry.email === expectedEmail ? entry.expiresAt : 0;
  }
  function useQuota(store, expectedId, admissionExpiresAt) {
    // Rotating a code does not reset the stable participant's rolling budget.
    const quotaKey = keyFor('begin-quota', expectedId);
    const saved = store.get(quotaKey);
    const at = now();
    if (admissionExpiresAt <= at) siacGmailDeny_();
    const deadline = at - attemptMs;
    let retained = [];
    if (saved != null) {
      if (!Array.isArray(saved) || saved.length > attemptLimit ||
          saved.some(t => !siacGmailClock_(t) || t > at)) siacGmailDeny_();
      retained = saved.filter(t => t > deadline);
    }
    if (retained.length >= attemptLimit) siacGmailDeny_();
    retained.push(at);
    store.set(quotaKey, retained, at + attemptMs);
  }
  function currentPrincipal(store, row) {
    if (!row || !siacGmailAscii_(row.principalId, 255) || !Number.isSafeInteger(row.epoch) || row.epoch < 0) return null;
    const p = deps.principal(store, row.principalId);
    return active(p) && p.id === row.principalId && p.epoch === row.epoch ? p : null;
  }
  function fetchJson(url, options, maxBytes) {
    const response = deps.fetch(url, {
      ...options, followRedirects: false, validateHttpsCertificates: true, muteHttpExceptions: true,
    });
    // UrlFetchApp buffers the transfer; maxBytes limits processing before text decoding/JSON, not download size.
    if (response.getResponseCode() !== 200 || response.getContent().length > maxBytes) siacGmailDeny_();
    const text = response.getContentText('UTF-8');
    if (typeof text !== 'string' || text.length > maxBytes) siacGmailDeny_();
    return siacGmailJson_(text);
  }

  function begin(input) {
    return siacGmailGuard_(() => {
      requireConfig();
      const challenge = checked32(input && input.challenge);
      const admissionHash = hash(checked32(input && input.admissionCode));
      return deps.transaction(store => {
        const entry = resolveAdmission(store, admissionHash);
        if (!entry) siacGmailDeny_();
        const expectedId = entry.id, expectedEmail = entry.email;
        useQuota(store, expectedId, entry.expiresAt);
        const attemptId = mint('attempt'), state = mint('state'), nonce = mint('nonce'), verifier = mint('pkce');
        const authorizationUrl = `${authorizeUrl}?${form({
          client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email',
          state, nonce, code_challenge: hash(verifier), code_challenge_method: 'S256',
        })}`;
        const stored = putNew(store, keyFor('state', state), {
          attemptId, challenge, nonce, verifier, admissionHash, expectedId, expectedEmail,
        }, attemptMs, entry.expiresAt);
        if (stored === null) return null;
        return { attemptId, authorizationUrl };
      }) || siacGmailDeny_();
    });
  }

  function callback(input) {
    return siacGmailGuard_(() => {
      requireConfig();
      const state = checked32(input && input.state);
      const code = input && input.code;
      if (!siacGmailAscii_(code, 2048)) siacGmailDeny_();
      const stateKey = keyFor('state', state);
      const attempt = deps.transaction(store => {
        const row = live(store, stateKey, now());
        if (!row) return null;
        store.remove(stateKey); // Single claim, irrevocable even if a later network step fails.
        const validUntil = Math.min(row.expiresAt, boundAdmissionExpiry(store, row));
        return now() < validUntil ? row : null;
      });
      if (!attempt) siacGmailDeny_();
      const attemptId = checked32(attempt.attemptId);
      const challenge = checked32(attempt.challenge);
      const nonce = checked32(attempt.nonce);
      const verifier = checked32(attempt.verifier);
      const tokens = fetchJson(tokenUrl, {
        method: 'post', contentType: 'application/x-www-form-urlencoded',
        payload: form({
          grant_type: 'authorization_code', code, client_id: clientId, client_secret: clientSecret,
          redirect_uri: redirectUri, code_verifier: verifier,
        }),
      }, 16384);
      if (!siacGmailJwtSize_(tokens.id_token)) siacGmailDeny_();
      const keys = fetchJson(jwksUrl, { method: 'get' }, 32768);
      const verifiedAt = now();
      if (attempt.expiresAt <= verifiedAt) siacGmailDeny_();
      const identity = siacGmailVerifyOidc_(tokens.id_token, keys, { clientId, nonce, now: verifiedAt });
      return deps.transaction(store => {
        const { admissionHash, expectedId, expectedEmail } = attempt;
        if (identity.email !== expectedEmail) siacGmailDeny_();
        const validUntil = Math.min(attempt.expiresAt, boundAdmissionExpiry(store, attempt));
        if (now() >= validUntil) siacGmailDeny_();
        const p = deps.observe(store, identity);
        const eligible = active(p) && p.id === expectedId;
        const handoff = mint('handoff');
        // Same callback and ticket shape even when observe returns no active link.
        const stored = putNew(store, keyFor('handoff', attemptId), {
          challenge, handoffHash: hash(handoff), admissionHash, expectedId, expectedEmail, principalId: eligible ? p.id : null,
          epoch: eligible ? p.epoch : null,
        }, handoffMs, validUntil);
        return stored === null ? null : { attemptId, handoff };
      }) || siacGmailDeny_();
    });
  }

  function redeem(input) {
    return siacGmailGuard_(() => {
      requireConfig();
      const key = keyFor('handoff', checked32(input && input.attemptId));
      const proofHash = hash(checked32(input && input.proof));
      const handoffHash = hash(checked32(input && input.handoff));
      return deps.transaction(store => {
        const row = live(store, key, now());
        if (!row) siacGmailDeny_();
        const matchesProof = siacGmailEqual_(row.challenge, proofHash);
        const matchesHandoff = siacGmailEqual_(row.handoffHash, handoffHash);
        if (!matchesProof || !matchesHandoff) siacGmailDeny_();
        store.remove(key);
        const validUntil = Math.min(row.expiresAt, boundAdmissionExpiry(store, row));
        if (now() >= validUntil || row.principalId !== row.expectedId || !currentPrincipal(store, row)) return null;
        const session = mint('session');
        const expiresAt = putNew(store, keyFor('session', session), {
          principalId: row.principalId, epoch: row.epoch,
        }, sessionMs, validUntil);
        return expiresAt === null ? null : { session, expiresAt };
      }) || siacGmailDeny_();
    });
  }

  function session(token, store) {
    // Supplying store is only for server callers already inside this ScriptLock.
    try {
      requireConfig();
      if (!siacGmailValue32_(token)) return null;
      const key = keyFor('session', token);
      const lookup = lockedStore => {
        const row = live(lockedStore, key, now());
        const p = currentPrincipal(lockedStore, row);
        return p && row.expiresAt > now() ? p : null;
      };
      return store === undefined ? deps.transaction(lookup) : lookup(store);
    } catch (_) {
      return null;
    }
  }

  function logout(token) {
    return siacGmailGuard_(() => {
      requireConfig();
      if (siacGmailValue32_(token)) {
        const key = keyFor('session', token);
        deps.transaction(store => { store.remove(key); });
      }
    });
  }

  return { begin, callback, redeem, session, logout };
}
