'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SIAC43_SRC_DIR = path.join(__dirname, '..', 'src');

function readSiac43Html(fileName) {
  const full = path.join(SIAC43_SRC_DIR, fileName);
  const entry = fs.lstatSync(full);
  if (!entry.isFile() || fs.realpathSync(full) !== full) {
    throw new Error(`SIAC 4.3: archivo HTML inválido ${fileName}.`);
  }
  return fs.readFileSync(full);
}

function replaceUnique(source, before, after, label) {
  const start = source.indexOf(before);
  if (start < 0 || source.indexOf(before, start + 1) !== -1) {
    throw new Error(`SIAC 4.3: ancla ausente o ambigua en ${label}.`);
  }
  return source.slice(0, start) + after + source.slice(start + before.length);
}

function patchEntries() {
  return new Map([
    ['Programs.gs', [
      ['seed-22', `function siacProgramSeed_() {
  return [{ id: 'piloto-programa-sintetico', name: 'Programa sintético de demostración' }];
}`, `function siacProgramSeed_() {
  return siac43Taxonomy_().programs.map(({ id, name, normalizedKey, levelId, levelName, facultyId, facultyName }) => ({
    id,
    name,
    normalizedKey,
    levelId,
    levelName,
    facultyId,
    facultyName,
    origin: 'official',
  }));
}`],
    ]],

    ['Domain.gs', [
      ['sync-programs-aliases', `function siacSyncPrograms_(state, seed, write) {
  if (!Array.isArray(seed)) throw new Error('Semilla de programas inválida.');
  const keysById = new Map([...state.programs.values()].map(program => [program.id, siacProgramNameKey_(program.name)]));
  const names = new Set(keysById.values());`, `function siacSyncPrograms_(state, seed, write) {
  if (!Array.isArray(seed)) throw new Error('Semilla de programas inválida.');
  const seedIds = new Set();
  const seedKeys = new Set();
  for (const item of seed) {
    if (item && typeof item.id === 'string' && item.id) seedIds.add(item.id);
    if (item && typeof item.name === 'string') {
      const sk = siacProgramNameKey_(item.name);
      if (sk) seedKeys.add(sk);
    }
  }
  const keysById = new Map();
  const names = new Set();
  for (const program of state.programs.values()) {
    const pKey = siacProgramNameKey_(program.name);
    keysById.set(program.id, pKey);
    if (program.archived === true) continue;
    if (!seedIds.has(program.id) && seedKeys.has(pKey)) continue;
    names.add(pKey);
  }`],
      ['sync-programs-persisted-id', `    if (keysById.has(id) && keysById.get(id) !== key) {
      siacFail_('CONFLICT', 'Un identificador de la lista ya pertenece a otro programa.');
    }
    keysById.set(id, key);
    if (names.has(key)) continue;
    names.add(key);
    programs.push({ id, name });`, `    const knownId = keysById.has(id);
    if (knownId && keysById.get(id) !== key) {
      siacFail_('CONFLICT', 'Un identificador de la lista ya pertenece a otro programa.');
    }
    keysById.set(id, key);
    if (names.has(key)) continue;
    names.add(key);
    // El ID ya está reservado en el diario, incluso si el programa está archivado.
    if (!knownId) programs.push({ id, name });`],
      ['dedup-programs', `function siacCreateProgram_(state, payload, context, write) {
  const name = siacLabel_(payload.name, 'el nombre', 180);`, `function siacCreateProgram_(state, payload, context, write) {
  if (typeof siac43CreateProgramRpc_ === 'function' && context?.allowLegacyCreateProgram !== true) {
    siacFail_('FORBIDDEN', 'La creación de programas requiere solicitud y doble autorización de Planeación.');
  }
  const name = typeof siac43ValidateNewProgram_ === 'function'
    ? siac43ValidateNewProgram_(state, payload.name).name
    : siacLabel_(payload.name, 'el nombre', 180);`],
      ['prepare-report-layout', `  const layout = siacVersionLayout_(readDocumentLayouts(), macrostructureId);
  const documentLayout = layout === undefined ? undefined : siacReadDocumentLayout_(layout, sections);`,
        `  const rawLayout = siacVersionLayout_(readDocumentLayouts(), macrostructureId);
  const layout = rawLayout === undefined ? undefined :
    (typeof siac43PrepareReportLayout_ === 'function' ? siac43PrepareReportLayout_(rawLayout, sections) : rawLayout);
  const documentLayout = layout === undefined ? undefined : siacReadDocumentLayout_(layout, sections);`],
    ]],

    ['GmailCode.gs', [
      ['callback-handoff-postmessage', `    const { handoff } = runtime.auth.callback(input);
    runtime.requireConfig();
    if (!siacGmailValue32_(handoff)) siacGmailDeny_();
    // Canonical base64url only. Never interpolate state, code, attemptId,
    // parameters, error details, or the session into callback HTML.
    return HtmlService.createHtmlOutput(
      '<!doctype html><html lang="es"><meta charset="utf-8"><title>SIAC</title>' +
      '<main><p>Copie este código en la pestaña inicial de SIAC.</p>' +
      \`<code id="siac-gmail-handoff">\${handoff}</code></main></html>\`);`,
      `    const { attemptId, handoff } = runtime.auth.callback(input);
    runtime.requireConfig();
    if (!siacGmailValue32_(attemptId) || !siacGmailValue32_(handoff)) siacGmailDeny_();
    // Canonical base64url only. Never interpolate code, state, error details, or session.
    return HtmlService.createHtmlOutput(
      '<!doctype html><html lang="es"><meta charset="utf-8"><title>SIAC — Universidad Cooperativa de Colombia</title>' +
      '<main style="font-family:Trebuchet MS,Calibri,sans-serif;max-width:480px;margin:2rem auto;padding:1.25rem;color:#1d2730">' +
      '<p id="siac-handoff-status" role="status">Autenticación completada. Regresando a SIAC…</p>' +
      '<div id="siac-handoff-fallback" hidden>' +
      '<p>Si SIAC sigue esperando la confirmación, copie este código en la pestaña inicial:</p>' +
      \`<code id="siac-gmail-handoff">\${handoff}</code></div></main>\` +
      '<script>(function(){' +
      \`var payload={type:'siac-handoff',attemptId:'\${attemptId}',handoff:'\${handoff}'};\` +
      'var acknowledged=false;var channel;' +
      'function accept(data){if(!data||data.type!=="siac-handoff-received"||data.attemptId!==payload.attemptId)return;' +
      'acknowledged=true;if(channel)channel.close();document.getElementById("siac-handoff-fallback").hidden=true;' +
      'document.getElementById("siac-gmail-handoff").textContent="";' +
      'document.getElementById("siac-handoff-status").textContent="Confirmación enviada. Puede cerrar esta ventana y continuar en SIAC.";' +
      'try{window.top.close();}catch(_){}' +
      '}' +
      'window.addEventListener("message",function(event){if(event.origin===window.location.origin)accept(event.data);});' +
      'try{var opener=window.top.opener;if(opener&&!opener.closed)opener.postMessage(payload,window.location.origin);}catch(_){}' +
      'try{if(typeof BroadcastChannel==="function"){channel=new BroadcastChannel("siac-oidc-"+payload.attemptId);' +
      'channel.onmessage=function(event){accept(event.data);};channel.postMessage(payload);}}catch(_){}' +
      'setTimeout(function(){if(!acknowledged)document.getElementById("siac-handoff-fallback").hidden=false;},2500);' +
      '})();</script></html>');`],
      ['auth-begin-optional-code', `function authBegin(input) {
  return siacGmailBrowserAuth_(auth => {
    if (!siacGmailFields_(input, ['challenge', 'admissionCode'])) siacGmailDeny_();
    const { attemptId, authorizationUrl } = auth.begin(input);
    return { attemptId, authorizationUrl };
  });
}`, `function authBegin(input) {
  return siacGmailBrowserAuth_(auth => {
    if (!siacObject_(input) || !(siacGmailFields_(input, ['challenge']) ||
        siacGmailFields_(input, ['challenge', 'admissionCode']))) siacGmailDeny_();
    const { attemptId, authorizationUrl } = auth.begin(input);
    return { attemptId, authorizationUrl };
  });
}
function authLocalRequestCode(input) {
  return siacGmailBrowserAuth_(() => siac44LocalAuthRpc_(siacGmailRuntime_(), 'requestCode', input));
}
function authLocalVerifyCode(input) {
  return siacGmailBrowserAuth_(() => siac44LocalAuthRpc_(siacGmailRuntime_(), 'verifyCode', input));
}
function authLocalChangePassword(input) {
  return siacGmailBrowserAuth_(() => siac44LocalAuthRpc_(siacGmailRuntime_(), 'changePassword', input));
}
function authLocalLogin(input) {
  return siacGmailBrowserAuth_(() => siac44LocalAuthRpc_(siacGmailRuntime_(), 'login', input));
}
function authLocalRecoverRequest(input) {
  return siacGmailBrowserAuth_(() => siac44LocalAuthRpc_(siacGmailRuntime_(), 'recoverRequest', input));
}
function authLocalRecoverConfirm(input) {
  return siacGmailBrowserAuth_(() => siac44LocalAuthRpc_(siacGmailRuntime_(), 'recoverConfirm', input));
}`],
    ]],

    ['GmailOidc.gs', [
      ['canonical-any-email', `function siacGmailCanonicalEmail_(value) {
  return siacGmailAscii_(value, 74) && /^[a-z0-9]+(?:\\.[a-z0-9]+)*@gmail\\.com$/i.test(value)
    ? value.toLowerCase() : null;
}`, `function siacGmailCanonicalEmail_(value) {
  if (!siacGmailAscii_(value, 254)) return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed !== value.toLowerCase() || !trimmed) return null;
  if (trimmed.endsWith('@gmail.com') || trimmed.endsWith('@googlemail.com')) {
    return /^[a-z0-9]+(?:\\.[a-z0-9]+)*@gmail\\.com$/.test(trimmed) ? trimmed : null;
  }
  if (/\\.(?:invalid|local|localhost)$/.test(trimmed)) return null;
  return /^[a-z0-9]+(?:[._-][a-z0-9]+)*@[a-z0-9-]+(?:\\.[a-z0-9-]+)+$/.test(trimmed) ? trimmed : null;
}`],
    ]],

    ['GmailAuth.gs', [
      ['direct-limit-const', '  const attemptLimit = 3;',
        '  const attemptLimit = 3;\n  const directAttemptLimit = 60;'],
      ['direct-quota-helper', '  function currentPrincipal(store, row) {', `  function useDirectQuota(store) {
    const quotaKey = keyFor('direct-begin-quota', 'global');
    const saved = store.get(quotaKey);
    const at = now();
    const deadline = at - attemptMs;
    let retained = [];
    if (saved != null) {
      if (!Array.isArray(saved) || saved.length > directAttemptLimit ||
          saved.some(t => !siacGmailClock_(t) || t > at)) siacGmailDeny_();
      retained = saved.filter(t => t > deadline);
    }
    if (retained.length >= directAttemptLimit) siacGmailDeny_();
    retained.push(at);
    store.set(quotaKey, retained, at + attemptMs);
  }
  function currentPrincipal(store, row) {`],
      ['begin-direct', `  function begin(input) {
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
        const authorizationUrl = \`\${authorizeUrl}?\${form({
          client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email',
          state, nonce, code_challenge: hash(verifier), code_challenge_method: 'S256',
        })}\`;
        const stored = putNew(store, keyFor('state', state), {
          attemptId, challenge, nonce, verifier, admissionHash, expectedId, expectedEmail,
        }, attemptMs, entry.expiresAt);
        if (stored === null) return null;
        return { attemptId, authorizationUrl };
      }) || siacGmailDeny_();
    });
  }`, `  function begin(input) {
    return siacGmailGuard_(() => {
      requireConfig();
      const challenge = checked32(input && input.challenge);
      const hasCode = siacGmailOwn_(input ?? {}, 'admissionCode') && input.admissionCode !== undefined;
      if (!hasCode) {
        return deps.transaction(store => {
          useDirectQuota(store);
          const attemptId = mint('attempt'), state = mint('state'), nonce = mint('nonce'), verifier = mint('pkce');
          const authorizationUrl = \`\${authorizeUrl}?\${form({
            client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email',
            prompt: 'select_account', state, nonce, code_challenge: hash(verifier), code_challenge_method: 'S256',
          })}\`;
          const stored = putNew(store, keyFor('state', state), {
            attemptId, challenge, nonce, verifier, direct: true,
          }, attemptMs, Number.MAX_SAFE_INTEGER);
          if (stored === null) return null;
          return { attemptId, authorizationUrl };
        }) || siacGmailDeny_();
      }
      const admissionHash = hash(checked32(input && input.admissionCode));
      return deps.transaction(store => {
        const entry = resolveAdmission(store, admissionHash);
        if (!entry) siacGmailDeny_();
        const expectedId = entry.id, expectedEmail = entry.email;
        useQuota(store, expectedId, entry.expiresAt);
        const attemptId = mint('attempt'), state = mint('state'), nonce = mint('nonce'), verifier = mint('pkce');
        const authorizationUrl = \`\${authorizeUrl}?\${form({
          client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email',
          prompt: 'select_account', state, nonce, code_challenge: hash(verifier), code_challenge_method: 'S256',
        })}\`;
        const stored = putNew(store, keyFor('state', state), {
          attemptId, challenge, nonce, verifier, admissionHash, expectedId, expectedEmail,
        }, attemptMs, entry.expiresAt);
        if (stored === null) return null;
        return { attemptId, authorizationUrl };
      }) || siacGmailDeny_();
    });
  }`],
      ['callback-direct-claim', `        const validUntil = Math.min(row.expiresAt, boundAdmissionExpiry(store, row));
        return now() < validUntil ? row : null;`,
      `        if (row.direct === true) return now() < row.expiresAt ? row : null;
        const validUntil = Math.min(row.expiresAt, boundAdmissionExpiry(store, row));
        return now() < validUntil ? row : null;`],
      ['callback-direct-observe', `      return deps.transaction(store => {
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
      }) || siacGmailDeny_();`, `      return deps.transaction(store => {
        if (attempt.direct === true) {
          const validUntil = attempt.expiresAt;
          if (now() >= validUntil) siacGmailDeny_();
          const p = deps.observe(store, identity, { direct: true });
          if (!active(p)) siacGmailDeny_();
          const handoff = mint('handoff');
          const stored = putNew(store, keyFor('handoff', attemptId), {
            challenge, handoffHash: hash(handoff), direct: true, principalId: p.id, epoch: p.epoch,
          }, handoffMs, validUntil);
          return stored === null ? null : { attemptId, handoff };
        }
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
      }) || siacGmailDeny_();`],
      ['redeem-direct', `        const validUntil = Math.min(row.expiresAt, boundAdmissionExpiry(store, row));
        if (now() >= validUntil || row.principalId !== row.expectedId || !currentPrincipal(store, row)) return null;`,
      `        const validUntil = row.direct === true ? row.expiresAt : Math.min(row.expiresAt, boundAdmissionExpiry(store, row));
        if (now() >= validUntil || (!row.direct && row.principalId !== row.expectedId) || !currentPrincipal(store, row)) return null;`],
      ['session-local-fields', `      const lookup = lockedStore => {
        const row = live(lockedStore, key, now());
        const p = currentPrincipal(lockedStore, row);
        return p && row.expiresAt > now() ? p : null;
      };`, `      const lookup = lockedStore => {
        const row = live(lockedStore, key, now());
        const p = currentPrincipal(lockedStore, row);
        if (!p || row.expiresAt <= now()) return null;
        if (row.local === true) {
          return {
            ...p,
            _localSession: {
              credVersion: row.credVersion,
              mustChangePassword: row.mustChangePassword === true,
            },
          };
        }
        return p;
      };`],
      ['logout-with-store', `  function logout(token) {
    return siacGmailGuard_(() => {
      requireConfig();
      if (siacGmailValue32_(token)) {
        const key = keyFor('session', token);
        deps.transaction(store => { store.remove(key); });
      }
    });
  }`, `  function logout(token, store) {
    return siacGmailGuard_(() => {
      requireConfig();
      if (siacGmailValue32_(token)) {
        const key = keyFor('session', token);
        if (store !== undefined) store.remove(key);
        else deps.transaction(locked => { locked.remove(key); });
      }
    });
  }`],
      ['rotate-session', `  return { begin, callback, redeem, session, logout };`, `  function issueLocal(updatedPrincipal, credVersion, mustChangePassword, store) {
    return siacGmailGuard_(() => {
      requireConfig();
      if (!active(updatedPrincipal) || !Number.isSafeInteger(credVersion) || credVersion < 0) siacGmailDeny_();
      const work = lockedStore => {
        const at = now();
        const current = deps.principal(lockedStore, updatedPrincipal.id);
        if (!active(current) || current.id !== updatedPrincipal.id || current.epoch !== updatedPrincipal.epoch) {
          siacGmailDeny_();
        }
        const nextSession = mint('session');
        const lifetime = mustChangePassword === true ? attemptMs : sessionMs;
        const expiresAt = putNew(lockedStore, keyFor('session', nextSession), {
          principalId: updatedPrincipal.id,
          epoch: updatedPrincipal.epoch,
          local: true,
          credVersion,
          mustChangePassword: mustChangePassword === true,
        }, lifetime, at + lifetime);
        if (expiresAt === null) siacGmailDeny_();
        return { session: nextSession, expiresAt, mustChangePassword: mustChangePassword === true };
      };
      return store === undefined ? deps.transaction(work) : work(store);
    });
  }

  function rotate(token, updatedPrincipal, store) {
    return siacGmailGuard_(() => {
      requireConfig();
      if (!siacGmailValue32_(token) || !active(updatedPrincipal)) siacGmailDeny_();
      const work = lockedStore => {
        const at = now();
        const oldKey = keyFor('session', token);
        const row = live(lockedStore, oldKey, at);
        if (!row || row.principalId !== updatedPrincipal.id) siacGmailDeny_();
        const current = deps.principal(lockedStore, updatedPrincipal.id);
        if (!active(current) || current.id !== updatedPrincipal.id || current.epoch !== updatedPrincipal.epoch) {
          siacGmailDeny_();
        }
        lockedStore.remove(oldKey);
        const nextSession = mint('session');
        const remaining = Math.min(sessionMs, row.expiresAt - at);
        const expiresAt = putNew(lockedStore, keyFor('session', nextSession), {
          principalId: updatedPrincipal.id, epoch: updatedPrincipal.epoch,
          ...(row.local === true ? { local: true, credVersion: row.credVersion, mustChangePassword: false } : {}),
        }, remaining, row.expiresAt);
        if (expiresAt === null) siacGmailDeny_();
        return { session: nextSession, expiresAt };
      };
      return store === undefined ? deps.transaction(work) : work(store);
    });
  }

  return { begin, callback, redeem, session, issueLocal, rotate, logout };`],
    ]],

    ['GmailRuntime.gs', [
      ['notify-tab-const', `const SIAC_GMAIL_INSTALL_MANIFEST_ = 'SIAC_GMAIL_INSTALL_MANIFEST';`,
        `const SIAC_GMAIL_INSTALL_MANIFEST_ = 'SIAC_GMAIL_INSTALL_MANIFEST';
const SIAC_43_NOTIFY_TAB_ = 'SIAC_NOTIFY_STATE';
const SIAC_44_MAIL_QUEUE_TAB_ = 'SIAC_MAIL_QUEUE';
const SIAC_44_LOCAL_AUTH_TAB_ = 'SIAC_LOCAL_AUTH';`],
      ['auth-types', `const SIAC_GMAIL_AUTH_TYPES_ = Object.freeze({
  'begin-quota': { lifetime: 5 * 60000, maxBytes: 240 },
  state: { lifetime: 5 * 60000, maxBytes: 820 },
  handoff: { lifetime: 2 * 60000, maxBytes: 700 },
  session: { lifetime: 30 * 60000, maxBytes: 280 },
});`, `const SIAC_GMAIL_AUTH_TYPES_ = Object.freeze({
  'begin-quota': { lifetime: 5 * 60000, maxBytes: 240 },
  'direct-begin-quota': { lifetime: 5 * 60000, maxBytes: 1400 },
  state: { lifetime: 5 * 60000, maxBytes: 900 },
  handoff: { lifetime: 2 * 60000, maxBytes: 700 },
  session: { lifetime: 30 * 60000, maxBytes: 420 },
});`],
      ['cache-store', `function siacGmailRuntimeStore_(properties, crypto, now, requireOpen) {
  const projectPrefix = SIAC_GMAIL_AUTH_PREFIX_, prefix = \`\${projectPrefix}\${crypto.authScope}:\`;
  const all = new Map();
  const counts = { quota: 0, artifact: 0 };
  // T1 consumes each preceding artifact. One start can live for <37 min
  // total and at most 3 starts fit in each 5 min.
  const limits = { quota: SIAC_GMAIL_REGISTRY_USERS_, artifact: SIAC_GMAIL_REGISTRY_USERS_ * 3 * Math.ceil((5 + 2 + 30) / 5) };
  const size = siacWorkspaceUtf8Bytes_;
  const liveKey = /^gmail:auth:(begin-quota|state|handoff|session):([A-Za-z0-9_-]{43})$/;
  const keyDetails = key => {
    const match = typeof key === 'string' && liveKey.exec(key);
    if (!match || !siacGmailValue32_(match[2])) siacGmailDeny_();
    return { type: SIAC_GMAIL_AUTH_TYPES_[match[1]], kind: match[1] === 'begin-quota' ? 'quota' : 'artifact' };
  };
  const storageKey = key => {
    requireOpen();
    keyDetails(key);
    return prefix + key;
  };
  // Include the complete property names as well as the authenticated values.
  // Keep the configuration budget separate; no live row is evicted to fit it.
  const fullKeyBytes = kind => prefix.length + \`gmail:auth:\${kind}:\`.length + 43;
  const maxArtifactBytes = Math.max(...['state', 'handoff', 'session'].map(kind =>
    fullKeyBytes(kind) + SIAC_GMAIL_AUTH_TYPES_[kind].maxBytes));
  const worst = limits.artifact * maxArtifactBytes +
    limits.quota * (fullKeyBytes('begin-quota') + SIAC_GMAIL_AUTH_TYPES_['begin-quota'].maxBytes) +
    SIAC_GMAIL_AUTH_CONFIG_BYTES_;
  if (worst >= 500000) siacGmailDeny_();
  let configBytes = 0;
  const discard = [];
  for (const [key, raw] of Object.entries(properties.getProperties())) {
    if (!key.startsWith(projectPrefix)) {
      configBytes += size(key) + size(raw);
      continue;
    }
    const namespaceEnd = projectPrefix.length + 43;
    if (!siacGmailValue32_(key.slice(projectPrefix.length, namespaceEnd)) || key[namespaceEnd] !== ':') siacGmailDeny_();
    const { type, kind } = keyDetails(key.slice(namespaceEnd + 1));
    if (!key.startsWith(prefix)) {
      discard.push(key); // A changed OAuth binding invalidates only ephemeral records.
      continue;
    }
    if (size(raw) > type.maxBytes) siacGmailDeny_();
    const wrapped = siacGmailJson_(raw);
    if (!siacGmailFields_(wrapped, ['text', 'tag']) || typeof wrapped.text !== 'string' ||
        !siacGmailEqual_(crypto.volatileMac(key, wrapped.text), wrapped.tag)) siacGmailDeny_();
    const entry = siacGmailJson_(wrapped.text);
    if (!siacGmailFields_(entry, ['expiresAt', 'row']) || !siacGmailClock_(entry.expiresAt)) siacGmailDeny_();
    if (entry.expiresAt <= now()) discard.push(key);
    else {
      counts[kind]++;
      all.set(key, entry);
    }
  }
  if (configBytes > SIAC_GMAIL_AUTH_CONFIG_BYTES_ ||
      Object.keys(limits).some(kind => counts[kind] > limits[kind])) siacGmailDeny_();
  for (const key of discard) properties.deleteProperty(key);
  return Object.freeze({
    get(key) {
      const entry = all.get(storageKey(key));
      return entry && entry.expiresAt > now() ? JSON.parse(JSON.stringify(entry.row)) : null;
    },
    set(key, row, expiresAt) {
      const stored = storageKey(key), at = now();
      const { type, kind } = keyDetails(key);
      const fresh = !all.has(stored);
      if ((fresh && counts[kind] >= limits[kind]) || !siacGmailClock_(expiresAt) ||
          expiresAt <= at || expiresAt > at + type.lifetime ||
          (kind === 'quota' ? (!Array.isArray(row) || row.length > 3) :
            (!siacGmailRecord_(row) || row.expiresAt !== expiresAt))) siacGmailDeny_();
      const text = JSON.stringify({ expiresAt, row });
      const raw = JSON.stringify({ text, tag: crypto.volatileMac(stored, text) });
      if (size(raw) > type.maxBytes) siacGmailDeny_();
      properties.setProperty(stored, raw);
      if (fresh) counts[kind]++;
      all.set(stored, JSON.parse(text));
    },
    remove(key) {
      const stored = storageKey(key);
      properties.deleteProperty(stored);
      if (all.delete(stored)) counts[keyDetails(key).kind]--;
    },
  });
}`, `function siacGmailRuntimeStore_(properties, crypto, now, requireOpen, injectedCache) {
  const projectPrefix = SIAC_GMAIL_AUTH_PREFIX_, prefix = \`\${projectPrefix}\${crypto.authScope}:\`;
  const cache = injectedCache || (typeof CacheService !== 'undefined' && CacheService &&
    typeof CacheService.getScriptCache === 'function' ? CacheService.getScriptCache() : null);
  if (!cache) siacGmailDeny_();
  const size = siacWorkspaceUtf8Bytes_;
  const liveKey = /^gmail:auth:(begin-quota|direct-begin-quota|state|handoff|session):([A-Za-z0-9_-]{43})$/;
  const keyDetails = key => {
    const match = typeof key === 'string' && liveKey.exec(key);
    if (!match || !siacGmailValue32_(match[2])) siacGmailDeny_();
    return { name: match[1], type: SIAC_GMAIL_AUTH_TYPES_[match[1]],
      kind: match[1].endsWith('quota') ? 'quota' : 'artifact' };
  };
  const storageKey = key => {
    requireOpen();
    keyDetails(key);
    return prefix + key;
  };
  let configBytes = 0;
  for (const [key, raw] of Object.entries(properties.getProperties())) {
    if (!key.startsWith(projectPrefix)) configBytes += size(key) + size(raw);
  }
  if (configBytes > SIAC_GMAIL_AUTH_CONFIG_BYTES_) siacGmailDeny_();
  return Object.freeze({
    get(key) {
      const stored = storageKey(key);
      const { type } = keyDetails(key);
      const raw = cache.get(stored);
      if (raw === null || raw === undefined) return null;
      if (typeof raw !== 'string' || size(raw) > type.maxBytes) siacGmailDeny_();
      const wrapped = siacGmailJson_(raw);
      if (!siacGmailFields_(wrapped, ['text', 'tag']) || typeof wrapped.text !== 'string' ||
          !siacGmailEqual_(crypto.volatileMac(stored, wrapped.text), wrapped.tag)) siacGmailDeny_();
      const entry = siacGmailJson_(wrapped.text);
      if (!siacGmailFields_(entry, ['expiresAt', 'row']) || !siacGmailClock_(entry.expiresAt)) siacGmailDeny_();
      if (entry.expiresAt <= now()) {
        cache.remove(stored);
        return null;
      }
      return JSON.parse(JSON.stringify(entry.row));
    },
    set(key, row, expiresAt) {
      const stored = storageKey(key), at = now();
      const { name, type, kind } = keyDetails(key);
      const maxQuota = name === 'direct-begin-quota' ? 60 : 3;
      if (!siacGmailClock_(expiresAt) || expiresAt <= at || expiresAt > at + type.lifetime ||
          (kind === 'quota' ? (!Array.isArray(row) || row.length > maxQuota) :
            (!siacGmailRecord_(row) || row.expiresAt !== expiresAt))) siacGmailDeny_();
      const text = JSON.stringify({ expiresAt, row });
      const raw = JSON.stringify({ text, tag: crypto.volatileMac(stored, text) });
      if (size(raw) > type.maxBytes) siacGmailDeny_();
      const ttl = Math.max(1, Math.min(21600, Math.ceil((expiresAt - at) / 1000)));
      cache.put(stored, raw, ttl);
    },
    remove(key) {
      const stored = storageKey(key);
      cache.remove(stored);
    },
  });
}`],
      ['founder-settings', `  return {
    enabled: bool('ENABLED'), paused: p('ENABLED') === 'false', setup: bool('SETUP_ENABLED'), master: master.toLowerCase(),
    oauth: { clientId, clientSecret, redirectUri }, authRevision,
    custody: { spreadsheetId, journalId, eventCapacity, ownerEmail, evidenceFolderId, docsFolderId,
      workflowPolicy: Object.freeze(policy), docsExport: bool('DOCS_EXPORT_ENABLED') },
  };`, `  const rawFounder = p('FOUNDER_EMAIL');
  if (rawFounder !== null && siacGmailCanonicalEmail_(rawFounder) !== rawFounder) siacGmailDeny_();
  return {
    enabled: bool('ENABLED'), paused: p('ENABLED') === 'false', setup: bool('SETUP_ENABLED'), master: master.toLowerCase(),
    founderEmail: rawFounder,
    mailEnabled: bool('MAIL_ENABLED'),
    oauth: { clientId, clientSecret, redirectUri }, authRevision,
    custody: { spreadsheetId, journalId, eventCapacity, ownerEmail, evidenceFolderId, docsFolderId,
      workflowPolicy: Object.freeze(policy), docsExport: bool('DOCS_EXPORT_ENABLED') },
  };`],
      ['registry-founder-deps', `  const registry = siacGmailRegistry_({
    ownerEmail, now, random, digest,
    requireEditor(store, action) {
      if (scopeFor(store).editorAction !== action) siacGmailDeny_();
      editor(action === 'bootstrapBind' ? 'enabled' : null);
    },`, `  const registry = siacGmailRegistry_({
    ownerEmail, founderEmail: settings.founderEmail, now, random, digest,
    requireEditor(store, action) {
      if (scopeFor(store).editorAction !== action) siacGmailDeny_();
      editor(action === 'bootstrapBind' ? 'enabled' : action === 'editorRecoverOwner' ? 'paused' : null);
    },
    requireLocalAuth(store, action) {
      if (scopeFor(store).localAuth !== true || !['localBind', 'recoveryRevoke'].includes(action)) siacGmailDeny_();
      requireConfig();
    },`],
      ['with-store-lock-flag', `  function withStore(guard, work, options = {}) {
    guard();
    recover(options.events);
    const scope = { ...options, guard };
    let open = true;
    const store = siacGmailRuntimeStore_(properties, crypto, now, () => { if (!open) siacGmailDeny_(); });
    scopes.set(store, scope);
    try {`, `  let inRuntimeLock = false;
  function withStore(guard, work, options = {}) {
    guard();
    recover(options.events);
    const scope = { ...options, guard };
    let open = true;
    const wasLocked = inRuntimeLock;
    inRuntimeLock = true;
    const store = siacGmailRuntimeStore_(properties, crypto, now, () => { if (!open) siacGmailDeny_(); });
    scopes.set(store, scope);
    try {`],
      ['with-store-unlock-flag', `    } finally {
      open = false;
      scopes.delete(store);
    }`, `    } finally {
      open = false;
      inRuntimeLock = wasLocked;
      scopes.delete(store);
    }`],
      ['upgrade-registry-grid-runtime', `  function reconcile() {
    editor('paused');
    privateCustody();
    return siacWorkspaceWithLock_(() => {
      editor('paused');
      installation();
      return { status: recover(undefined, true) ? 'confirmed' : 'clear' };
    });
  }`, `  function reconcile() {
    editor('paused');
    privateCustody();
    return siacWorkspaceWithLock_(() => {
      editor('paused');
      installation();
      return { status: recover(undefined, true) ? 'confirmed' : 'clear' };
    });
  }
  function upgradeRegistryGrid() {
    editor('paused');
    privateCustody();
    return siacWorkspaceWithLock_(() => {
      editor('paused');
      requireReady();
      recover(undefined, true);
      return db.upgradeGrid();
    });
  }
  function editorFounderAction(mode, action, slot, fields, input) {
    const guard = () => { editor(mode); requireReady(); };
    guard();
    privateCustody();
    const parsed = editorInput(input, slot, fields);
    return siacWorkspaceWithLock_(() => withStore(guard,
      store => registry.mutate(store, { editor: true }, { action, ...parsed }),
      { editorAction: action, allowFullRead: true }));
  }
  function founderBootstrap(input) {
    return editorFounderAction(null, 'founderBootstrap', 'FOUNDER', ['requestId', 'email', 'fullName'], input);
  }
  function migrateFounder(input) {
    return editorFounderAction(null, 'migrateFounder', 'FOUNDER', ['requestId', 'email', 'fullName'], input);
  }
  function recoverOwner(input) {
    return editorFounderAction('paused', 'editorRecoverOwner', 'RECOVER_OWNER', ['requestId', 'targetPrincipalId', 'reason'], input);
  }
  const notifyState = (() => {
    const title = SIAC_43_NOTIFY_TAB_;
    const maxUsers = SIAC_GMAIL_REGISTRY_USERS_;
    const maxReadKeys = 48;
    const sheetFields = 'properties(sheetId,title,sheetType,gridProperties(rowCount,columnCount))';
    const withLock = work => (inRuntimeLock ? work() : siacWorkspaceWithLock_(work));
    const empty = principalId => ({ v: 1, principalId, watermarkAt: null, readKeys: [] });
    const normalizeState = (principalId, rawState) => {
      if (!siacGmailRecord_(rawState) || rawState.v !== 1 || rawState.principalId !== principalId) siacGmailDeny_();
      const watermarkAt = rawState.watermarkAt === null || rawState.watermarkAt === undefined ? null : rawState.watermarkAt;
      if (watermarkAt !== null && (typeof watermarkAt !== 'string' || !Number.isFinite(Date.parse(watermarkAt)))) siacGmailDeny_();
      const rawKeys = rawState.readKeys === undefined ? [] : rawState.readKeys;
      if (!Array.isArray(rawKeys) || rawKeys.some(k => typeof k !== 'string' || !k.length || k.length > 256)) siacGmailDeny_();
      const deduped = [];
      const seen = new Set();
      for (const k of rawKeys) {
        if (seen.has(k)) continue;
        seen.add(k);
        deduped.push(k);
      }
      return { v: 1, principalId, watermarkAt, readKeys: deduped.slice(-maxReadKeys) };
    };
    const readSheet = () => {
      const discovery = Sheets.Spreadsheets.get(spreadsheetId, { fields: \`sheets(\${sheetFields})\` });
      const matches = (discovery.sheets ?? []).filter(s => s.properties?.title === title);
      if (matches.length > 1) siacGmailDeny_();
      if (!matches.length) return { exists: false, sheet: null, rows: [] };
      const prop = matches[0].properties;
      if (!Number.isSafeInteger(prop.sheetId) || prop.sheetId < 0 || prop.sheetType !== 'GRID' ||
          prop.gridProperties?.columnCount !== 2 ||
          !Number.isSafeInteger(prop.gridProperties?.rowCount) ||
          prop.gridProperties.rowCount < 2 || prop.gridProperties.rowCount > maxUsers + 1) {
        siacGmailDeny_();
      }
      const read = Sheets.Spreadsheets.get(spreadsheetId, {
        ranges: [\`\${title}!A1:B\${prop.gridProperties.rowCount}\`],
        fields: \`sheets(\${sheetFields},data(startRow,startColumn,rowData(values(userEnteredValue))))\`,
      });
      if (read.sheets?.length !== 1 || read.sheets[0]?.properties?.sheetId !== prop.sheetId) siacGmailDeny_();
      const rowData = read.sheets[0].data?.[0]?.rowData ?? [];
      const rows = rowData.map(r => {
        const vals = r?.values ?? [];
        return [vals[0]?.userEnteredValue?.stringValue ?? '', vals[1]?.userEnteredValue?.stringValue ?? ''];
      });
      return { exists: true, sheet: prop, rows };
    };
    const decodeRow = (principalId, cells) => {
      if (!cells || cells[0] !== principalId || typeof cells[1] !== 'string' || !cells[1]) siacGmailDeny_();
      const parsed = siacGmailJson_(cells[1]);
      if (!siacGmailFields_(parsed, ['state', 'tag']) || typeof parsed.tag !== 'string' || !siacGmailValue32_(parsed.tag)) {
        siacGmailDeny_();
      }
      const stateObj = normalizeState(principalId, parsed.state);
      const expectedTag = mac('notify-state-v1', JSON.stringify([principalId, stateObj]));
      if (!siacGmailEqual_(expectedTag, parsed.tag)) siacGmailDeny_();
      return stateObj;
    };
    return Object.freeze({
      readFor(principalId) {
        if (!siacGmailValue32_(principalId)) siacGmailDeny_();
        return withLock(() => {
          const snap = readSheet();
          if (!snap.exists) return empty(principalId);
          let found = null;
          for (let i = 1; i < snap.rows.length; i++) {
            const row = snap.rows[i];
            if (!row[0] && !row[1]) continue;
            if (row[0] === principalId) {
              if (found !== null) siacGmailDeny_();
              found = decodeRow(principalId, row);
            }
          }
          return found ?? empty(principalId);
        });
      },
      writeFor(principalId, nextState) {
        if (!siacGmailValue32_(principalId)) siacGmailDeny_();
        const normalized = normalizeState(principalId, nextState);
        const tag = mac('notify-state-v1', JSON.stringify([principalId, normalized]));
        const sealedJson = JSON.stringify({ state: normalized, tag });
        return withLock(() => {
          const snap = readSheet();
          if (!snap.exists) {
            const tabs = sheets();
            const sheetId = selectSheetId(tabs, 2060000000, -1);
            Sheets.Spreadsheets.batchUpdate({
              requests: [{
                addSheet: {
                  properties: {
                    sheetId,
                    title,
                    gridProperties: { rowCount: maxUsers + 1, columnCount: 2 },
                  },
                },
              }],
            }, spreadsheetId);
            const writeValues = [['principalId', 'sealedState'], [principalId, sealedJson]];
            if (Sheets.Spreadsheets.Values && typeof Sheets.Spreadsheets.Values.update === 'function') {
              Sheets.Spreadsheets.Values.update({ values: writeValues }, spreadsheetId, \`\${title}!A1:B2\`, { valueInputOption: 'RAW' });
            } else {
              Sheets.Spreadsheets.batchUpdate({
                requests: [{
                  updateCells: {
                    start: { sheetId, rowIndex: 0, columnIndex: 0 },
                    rows: writeValues.map(r => ({ values: r.map(v => ({ userEnteredValue: { stringValue: v } })) })),
                    fields: 'userEnteredValue',
                  },
                }],
              }, spreadsheetId);
            }
            return normalized;
          }
          let targetRowIdx = -1;
          let firstEmpty = -1;
          for (let i = 1; i < snap.rows.length; i++) {
            const row = snap.rows[i];
            if (!row[0] && !row[1]) {
              if (firstEmpty < 0) firstEmpty = i;
              continue;
            }
            if (row[0] === principalId) {
              if (targetRowIdx >= 0) siacGmailDeny_();
              decodeRow(principalId, row);
              targetRowIdx = i;
            }
          }
          if (targetRowIdx < 0) {
            targetRowIdx = firstEmpty >= 0 ? firstEmpty : Math.max(1, snap.rows.length);
            if (targetRowIdx > maxUsers) siacGmailDeny_();
          }
          if (Sheets.Spreadsheets.Values && typeof Sheets.Spreadsheets.Values.update === 'function') {
            Sheets.Spreadsheets.Values.update(
              { values: [[principalId, sealedJson]] },
              spreadsheetId,
              \`\${title}!A\${targetRowIdx + 1}:B\${targetRowIdx + 1}\`,
              { valueInputOption: 'RAW' }
            );
          } else {
            Sheets.Spreadsheets.batchUpdate({
              requests: [{
                updateCells: {
                  start: { sheetId: snap.sheet.sheetId, rowIndex: targetRowIdx, columnIndex: 0 },
                  rows: [{ values: [
                    { userEnteredValue: { stringValue: principalId } },
                    { userEnteredValue: { stringValue: sealedJson } },
                  ] }],
                  fields: 'userEnteredValue',
                },
              }],
            }, spreadsheetId);
          }
          return normalized;
        });
      },
    });
  })();
  const mailQueue = (() => {
    const title = SIAC_44_MAIL_QUEUE_TAB_;
    const maxPending = 100;
    const maxSentKeys = 240;
    const retryDelayMs = 5 * 60 * 1000;
    const maxAttempts = 3;
    const rowCount = maxPending + 2;
    const sheetFields = 'properties(sheetId,title,sheetType,gridProperties(rowCount,columnCount))';
    const withLock = work => (inRuntimeLock ? work() : siacWorkspaceWithLock_(work));
    const cleanNotice = raw => {
      if (!siacGmailRecord_(raw) || typeof raw.dedupeKey !== 'string' || !raw.dedupeKey || raw.dedupeKey.length > 256 ||
          typeof raw.toEmail !== 'string' || !siacEmail_(raw.toEmail)) siacGmailDeny_();
      const str = (v, cap) => (typeof v === 'string' ? v.slice(0, cap) : '');
      return {
        dedupeKey: raw.dedupeKey,
        toEmail: raw.toEmail,
        type: str(raw.type, 48),
        recipientName: str(raw.recipientName, 160),
        programName: str(raw.programName, 200),
        reportTitle: str(raw.reportTitle, 200),
        activity: str(raw.activity, 200),
        responsible: str(raw.responsible, 320),
        dueDate: raw.dueDate === null || raw.dueDate === undefined ? null : str(raw.dueDate, 24),
      };
    };
    const decodeRow = (rowKey, rawJson, normalize) => {
      if (typeof rawJson !== 'string' || !rawJson) siacGmailDeny_();
      const parsed = siacGmailJson_(rawJson);
      if (!siacGmailFields_(parsed, ['data', 'tag']) || typeof parsed.tag !== 'string' || !siacGmailValue32_(parsed.tag)) {
        siacGmailDeny_();
      }
      const obj = normalize(parsed.data);
      if (!siacGmailEqual_(mac('mail-queue-v1', JSON.stringify([rowKey, obj])), parsed.tag)) siacGmailDeny_();
      return obj;
    };
    const normalizeSent = raw => {
      if (!siacGmailRecord_(raw) || raw.v !== 1 || !Array.isArray(raw.keys) ||
          raw.keys.some(k => !siacGmailValue32_(k))) siacGmailDeny_();
      return { v: 1, keys: raw.keys.slice(-maxSentKeys) };
    };
    const normalizeItem = (rowKey, raw) => {
      if (!siacGmailRecord_(raw) || raw.v !== 1 || raw.dedupeHash !== rowKey ||
          !Number.isSafeInteger(raw.attempts) || raw.attempts < 0 || raw.attempts > maxAttempts ||
          !siacGmailClock_(raw.nextAttemptAt) || !siacGmailClock_(raw.createdAt)) siacGmailDeny_();
      return {
        v: 1,
        dedupeHash: rowKey,
        notice: cleanNotice(raw.notice),
        attempts: raw.attempts,
        nextAttemptAt: raw.nextAttemptAt,
        createdAt: raw.createdAt,
      };
    };
    const sealRow = (rowKey, obj) => JSON.stringify({
      data: obj,
      tag: mac('mail-queue-v1', JSON.stringify([rowKey, obj])),
    });
    const writeGridRows = (sheetId, startRow, pairs) => {
      if (!pairs.length) return;
      if (Sheets.Spreadsheets.Values && typeof Sheets.Spreadsheets.Values.update === 'function') {
        Sheets.Spreadsheets.Values.update(
          { values: pairs },
          spreadsheetId,
          \`\${title}!A\${startRow + 1}:B\${startRow + pairs.length}\`,
          { valueInputOption: 'RAW' }
        );
      } else {
        Sheets.Spreadsheets.batchUpdate({
          requests: [{
            updateCells: {
              start: { sheetId, rowIndex: startRow, columnIndex: 0 },
              rows: pairs.map(r => ({ values: r.map(v => ({ userEnteredValue: { stringValue: v } })) })),
              fields: 'userEnteredValue',
            },
          }],
        }, spreadsheetId);
      }
    };
    const readSheet = () => {
      const discovery = Sheets.Spreadsheets.get(spreadsheetId, { fields: \`sheets(\${sheetFields})\` });
      const matches = (discovery.sheets ?? []).filter(s => s.properties?.title === title);
      if (matches.length > 1) siacGmailDeny_();
      if (!matches.length) return { exists: false, sheet: null, sent: { v: 1, keys: [] }, items: new Map(), emptyRows: [] };
      const prop = matches[0].properties;
      if (!Number.isSafeInteger(prop.sheetId) || prop.sheetId < 0 || prop.sheetType !== 'GRID' ||
          prop.gridProperties?.columnCount !== 2 || prop.gridProperties?.rowCount !== rowCount) siacGmailDeny_();
      const read = Sheets.Spreadsheets.get(spreadsheetId, {
        ranges: [\`\${title}!A1:B\${rowCount}\`],
        fields: \`sheets(\${sheetFields},data(startRow,startColumn,rowData(values(userEnteredValue))))\`,
      });
      if (read.sheets?.length !== 1 || read.sheets[0]?.properties?.sheetId !== prop.sheetId) siacGmailDeny_();
      const rowData = read.sheets[0].data?.[0]?.rowData ?? [];
      const cell = (r, c) => rowData[r]?.values?.[c]?.userEnteredValue?.stringValue ?? '';
      let sent = { v: 1, keys: [] };
      if (cell(1, 0) || cell(1, 1)) {
        if (cell(1, 0) !== '__sent__') siacGmailDeny_();
        sent = decodeRow('__sent__', cell(1, 1), normalizeSent);
      }
      const items = new Map();
      const emptyRows = [];
      for (let i = 2; i < rowCount; i++) {
        const k = cell(i, 0);
        const v = cell(i, 1);
        if (!k && !v) {
          emptyRows.push(i);
          continue;
        }
        if (!siacGmailValue32_(k) || items.has(k)) siacGmailDeny_();
        items.set(k, { rowIdx: i, item: decodeRow(k, v, raw => normalizeItem(k, raw)) });
      }
      return { exists: true, sheet: prop, sent, items, emptyRows };
    };
    const ensureSheet = () => {
      const tabs = sheets();
      const sheetId = selectSheetId(tabs, 2070000000, -1);
      Sheets.Spreadsheets.batchUpdate({
        requests: [{
          addSheet: { properties: { sheetId, title, gridProperties: { rowCount, columnCount: 2 } } },
        }],
      }, spreadsheetId);
      writeGridRows(sheetId, 0, [
        ['queueKey', 'sealedState'],
        ['__sent__', sealRow('__sent__', { v: 1, keys: [] })],
      ]);
      return sheetId;
    };
    return Object.freeze({
      enqueueAndClaimDue(notices, nowMs) {
        const at = Number.isSafeInteger(nowMs) ? nowMs : now();
        if (!siacGmailClock_(at)) siacGmailDeny_();
        const list = Array.isArray(notices) ? notices : [];
        return withLock(() => {
          const snap = readSheet();
          const sentSet = new Set(snap.sent.keys);
          const toInsert = [];
          const seenBatch = new Set();
          for (const raw of list) {
            const notice = cleanNotice(raw);
            const dedupeHash = digest(notice.dedupeKey);
            if (seenBatch.has(dedupeHash) || sentSet.has(dedupeHash) || snap.items.has(dedupeHash)) continue;
            seenBatch.add(dedupeHash);
            toInsert.push({
              v: 1,
              dedupeHash,
              notice,
              attempts: 0,
              nextAttemptAt: at,
              createdAt: at,
            });
          }
          if (!snap.exists && !toInsert.length) return [];
          let sheetId = snap.sheet?.sheetId;
          let freeRows = snap.emptyRows.slice();
          if (!snap.exists) {
            sheetId = ensureSheet();
            freeRows = [];
            for (let i = 2; i < rowCount; i++) freeRows.push(i);
          }
          for (const item of toInsert) {
            if (!freeRows.length) break;
            const rowIdx = freeRows.shift();
            writeGridRows(sheetId, rowIdx, [[item.dedupeHash, sealRow(item.dedupeHash, item)]]);
            snap.items.set(item.dedupeHash, { rowIdx, item });
          }
          const due = [];
          for (const { item } of snap.items.values()) {
            if (item.attempts < maxAttempts && item.nextAttemptAt <= at) {
              due.push(JSON.parse(JSON.stringify(item)));
            }
          }
          due.sort((a, b) => a.createdAt - b.createdAt);
          return due;
        });
      },
      commitResults(outcomes, nowMs) {
        if (!Array.isArray(outcomes) || !outcomes.length) return;
        const at = Number.isSafeInteger(nowMs) ? nowMs : now();
        if (!siacGmailClock_(at)) siacGmailDeny_();
        return withLock(() => {
          const snap = readSheet();
          if (!snap.exists) return;
          const sentList = snap.sent.keys.slice();
          const sentSet = new Set(sentList);
          let sentDirty = false;
          for (const out of outcomes) {
            if (!out || !siacGmailValue32_(out.dedupeHash)) continue;
            const entry = snap.items.get(out.dedupeHash);
            if (!entry) continue;
            const { rowIdx, item } = entry;
            const nextAttempts = item.attempts + 1;
            if (out.sent === true || nextAttempts >= maxAttempts) {
              writeGridRows(snap.sheet.sheetId, rowIdx, [['', '']]);
              if (!sentSet.has(item.dedupeHash)) {
                sentSet.add(item.dedupeHash);
                sentList.push(item.dedupeHash);
                sentDirty = true;
              }
            } else {
              const updated = { ...item, attempts: nextAttempts, nextAttemptAt: at + retryDelayMs };
              writeGridRows(snap.sheet.sheetId, rowIdx, [[item.dedupeHash, sealRow(item.dedupeHash, updated)]]);
            }
          }
          if (sentDirty) {
            const nextSent = { v: 1, keys: sentList.slice(-maxSentKeys) };
            writeGridRows(snap.sheet.sheetId, 1, [['__sent__', sealRow('__sent__', nextSent)]]);
          }
        });
      },
    });
  })();
  const localAuth = (() => {
    const title = SIAC_44_LOCAL_AUTH_TAB_;
    const maxUsers = SIAC_GMAIL_REGISTRY_USERS_;
    const rowCount = maxUsers + 2;
    const validKey = k => k === '__otp_global__' || siacGmailValue32_(k);
    const sheetFields = 'properties(sheetId,title,sheetType,gridProperties(rowCount,columnCount))';
    const withLock = work => (inRuntimeLock ? work() : siacWorkspaceWithLock_(work));
    const empty = principalId => ({
      v: 1,
      principalId,
      credVersion: 0,
      passwordHash: null,
      passwordSalt: null,
      kdfIterations: 0,
      mustChangePassword: false,
      otpHash: null,
      otpPurpose: null,
      otpExpiresAt: null,
      otpAttempts: 0,
      otpWindowStart: 0,
      otpSentCount: 0,
      otpLastSentAt: 0,
      failedLogins: 0,
      lockUntil: 0,
    });
    const normalize = (principalId, raw) => {
      if (!siacGmailRecord_(raw) || raw.v !== 1 || raw.principalId !== principalId) siacGmailDeny_();
      const strOrNull = (v, cap) => (v === null || v === undefined ? null : (typeof v === 'string' && v.length <= cap ? v : siacGmailDeny_()));
      const num = (v, min = 0) => (Number.isSafeInteger(v) && v >= min ? v : siacGmailDeny_());
      return {
        v: 1,
        principalId,
        credVersion: num(raw.credVersion, 0),
        passwordHash: strOrNull(raw.passwordHash, 128),
        passwordSalt: strOrNull(raw.passwordSalt, 128),
        kdfIterations: num(raw.kdfIterations ?? 0, 0),
        mustChangePassword: raw.mustChangePassword === true,
        otpHash: strOrNull(raw.otpHash, 128),
        otpPurpose: raw.otpPurpose === null || raw.otpPurpose === undefined ? null :
          (['invite', 'recovery'].includes(raw.otpPurpose) ? raw.otpPurpose : siacGmailDeny_()),
        otpExpiresAt: raw.otpExpiresAt === null || raw.otpExpiresAt === undefined ? null : num(raw.otpExpiresAt, 0),
        otpAttempts: num(raw.otpAttempts ?? 0, 0),
        otpWindowStart: num(raw.otpWindowStart ?? 0, 0),
        otpSentCount: num(raw.otpSentCount ?? 0, 0),
        otpLastSentAt: num(raw.otpLastSentAt ?? 0, 0),
        failedLogins: num(raw.failedLogins ?? 0, 0),
        lockUntil: num(raw.lockUntil ?? 0, 0),
      };
    };
    const readSheet = () => {
      const discovery = Sheets.Spreadsheets.get(spreadsheetId, { fields: \`sheets(\${sheetFields})\` });
      const matches = (discovery.sheets ?? []).filter(s => s.properties?.title === title);
      if (matches.length > 1) siacGmailDeny_();
      if (!matches.length) return { exists: false, sheet: null, rows: [] };
      const prop = matches[0].properties;
      if (!Number.isSafeInteger(prop.sheetId) || prop.sheetId < 0 || prop.sheetType !== 'GRID' ||
          prop.gridProperties?.columnCount !== 2 || prop.gridProperties?.rowCount !== rowCount) siacGmailDeny_();
      const read = Sheets.Spreadsheets.get(spreadsheetId, {
        ranges: [\`\${title}!A1:B\${rowCount}\`],
        fields: \`sheets(\${sheetFields},data(startRow,startColumn,rowData(values(userEnteredValue))))\`,
      });
      if (read.sheets?.length !== 1 || read.sheets[0]?.properties?.sheetId !== prop.sheetId) siacGmailDeny_();
      const rowData = read.sheets[0].data?.[0]?.rowData ?? [];
      const rows = rowData.map(r => {
        const vals = r?.values ?? [];
        return [vals[0]?.userEnteredValue?.stringValue ?? '', vals[1]?.userEnteredValue?.stringValue ?? ''];
      });
      return { exists: true, sheet: prop, rows };
    };
    const decodeRow = (principalId, cells) => {
      if (!cells || cells[0] !== principalId || typeof cells[1] !== 'string' || !cells[1]) siacGmailDeny_();
      const parsed = siacGmailJson_(cells[1]);
      if (!siacGmailFields_(parsed, ['auth', 'tag']) || typeof parsed.tag !== 'string' || !siacGmailValue32_(parsed.tag)) {
        siacGmailDeny_();
      }
      const obj = normalize(principalId, parsed.auth);
      if (!siacGmailEqual_(mac('local-auth-v1', JSON.stringify([principalId, obj])), parsed.tag)) siacGmailDeny_();
      return obj;
    };
    const readInLock = principalId => {
      if (!validKey(principalId)) siacGmailDeny_();
      const snap = readSheet();
      if (!snap.exists) return empty(principalId);
      let found = null;
      for (let i = 1; i < snap.rows.length; i++) {
        const row = snap.rows[i];
        if (!row[0] && !row[1]) continue;
        if (row[0] === principalId) {
          if (found !== null) siacGmailDeny_();
          found = decodeRow(principalId, row);
        }
      }
      return found ?? empty(principalId);
    };
    const writeInLock = (principalId, nextAuth) => {
      if (!validKey(principalId)) siacGmailDeny_();
      const normalized = normalize(principalId, nextAuth);
      const tag = mac('local-auth-v1', JSON.stringify([principalId, normalized]));
      const sealedJson = JSON.stringify({ auth: normalized, tag });
      const snap = readSheet();
      if (!snap.exists) {
        const tabs = sheets();
        const sheetId = selectSheetId(tabs, 2080000000, -1);
        Sheets.Spreadsheets.batchUpdate({
          requests: [{ addSheet: { properties: { sheetId, title, gridProperties: { rowCount, columnCount: 2 } } } }],
        }, spreadsheetId);
        const writeValues = [['principalId', 'sealedAuth'], [principalId, sealedJson]];
        if (Sheets.Spreadsheets.Values && typeof Sheets.Spreadsheets.Values.update === 'function') {
          Sheets.Spreadsheets.Values.update({ values: writeValues }, spreadsheetId, \`\${title}!A1:B2\`, { valueInputOption: 'RAW' });
        } else {
          Sheets.Spreadsheets.batchUpdate({
            requests: [{
              updateCells: {
                start: { sheetId, rowIndex: 0, columnIndex: 0 },
                rows: writeValues.map(r => ({ values: r.map(v => ({ userEnteredValue: { stringValue: v } })) })),
                fields: 'userEnteredValue',
              },
            }],
          }, spreadsheetId);
        }
        return normalized;
      }
      let targetRowIdx = -1;
      let firstEmpty = -1;
      for (let i = 1; i < snap.rows.length; i++) {
        const row = snap.rows[i];
        if (!row[0] && !row[1]) {
          if (firstEmpty < 0) firstEmpty = i;
          continue;
        }
        if (row[0] === principalId) {
          if (targetRowIdx >= 0) siacGmailDeny_();
          decodeRow(principalId, row);
          targetRowIdx = i;
        }
      }
      if (targetRowIdx < 0) {
        targetRowIdx = firstEmpty >= 0 ? firstEmpty : Math.max(1, snap.rows.length);
        if (targetRowIdx >= rowCount) siacGmailDeny_();
      }
      if (Sheets.Spreadsheets.Values && typeof Sheets.Spreadsheets.Values.update === 'function') {
        Sheets.Spreadsheets.Values.update({ values: [[principalId, sealedJson]] }, spreadsheetId,
          \`\${title}!A\${targetRowIdx + 1}:B\${targetRowIdx + 1}\`, { valueInputOption: 'RAW' });
      } else {
        Sheets.Spreadsheets.batchUpdate({
          requests: [{
            updateCells: {
              start: { sheetId: snap.sheet.sheetId, rowIndex: targetRowIdx, columnIndex: 0 },
              rows: [{ values: [
                { userEnteredValue: { stringValue: principalId } },
                { userEnteredValue: { stringValue: sealedJson } },
              ] }],
              fields: 'userEnteredValue',
            },
          }],
        }, spreadsheetId);
      }
      return normalized;
    };
    return Object.freeze({
      macSecret: (purpose, text) => mac(\`local-\${purpose}\`, text),
      randomHex: purpose => siacGmailHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, random(purpose), Utilities.Charset.UTF_8)).slice(0, 32),
      randomDigits6: purpose => {
        for (let attempt = 0; attempt < 32; attempt++) {
          const token = random(\`\${purpose}:\${attempt}\`);
          const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token, Utilities.Charset.UTF_8);
          const u32 = (((bytes[0] & 255) << 24) | ((bytes[1] & 255) << 16) | ((bytes[2] & 255) << 8) | (bytes[3] & 255)) >>> 0;
          if (u32 < 4294000000) return String(u32 % 1000000).padStart(6, '0');
        }
        siacGmailDeny_();
      },
      consumeGlobalOtpBudget(atMs) {
        const at = Number.isSafeInteger(atMs) ? atMs : now();
        return withLock(() => {
          const g = readInLock('__otp_global__');
          let hStart = g.otpWindowStart || at;
          let hCount = g.otpSentCount || 0;
          if (at - hStart >= 3600000) { hStart = at; hCount = 0; }
          let dStart = g.otpLastSentAt || at;
          let dCount = g.otpAttempts || 0;
          if (at - dStart >= 86400000) { dStart = at; dCount = 0; }
          if (hCount >= 25 || dCount >= 60) return false;
          writeInLock('__otp_global__', {
            ...g,
            otpWindowStart: hStart,
            otpSentCount: hCount + 1,
            otpLastSentAt: dStart,
            otpAttempts: dCount + 1,
          });
          return true;
        });
      },
      credVersionFor(principalId) {
        return withLock(() => readInLock(principalId).credVersion);
      },
      readFor(principalId) {
        return withLock(() => readInLock(principalId));
      },
      writeFor(principalId, nextAuth) {
        return withLock(() => writeInLock(principalId, nextAuth));
      },
    });
  })();
  const mail = Object.freeze({` + `
    enabled: () => currentSettings().mailEnabled === true,
    redirectUri: settings.oauth.redirectUri,
    remainingQuota: () => {
      if (currentSettings().mailEnabled !== true || typeof MailApp === 'undefined' || !MailApp ||
          typeof MailApp.getRemainingDailyQuota !== 'function') return 0;
      return MailApp.getRemainingDailyQuota();
    },
    send: message => {
      if (currentSettings().mailEnabled !== true || typeof MailApp === 'undefined' || !MailApp ||
          typeof MailApp.sendEmail !== 'function') return false;
      MailApp.sendEmail(message);
      return true;
    },
  });`],
      ['expose-notify-mail-runtime', `    }, auth, registry, transaction, journalTransaction }),`,
        `    }, auth, registry, transaction, journalTransaction, localAuthTransaction(work) {
      return siacWorkspaceWithLock_(() => withStore(() => { requireConfig(); }, work, { localAuth: true }));
    }, notifyState, mailQueue, localAuth, mail }),`],
      ['export-upgrade-registry-grid', `    initialize, bootstrap, candidate, bootstrapReceipt, reconcile,
  };`, `    initialize, bootstrap, candidate, bootstrapReceipt, reconcile, upgradeRegistryGrid,
    founderBootstrap, migrateFounder, recoverOwner,
  };`],
    ]],

    ['GmailRegistry.gs', [
      ['scale-users-and-lanes', `const SIAC_GMAIL_REGISTRY_USERS_ = 16;
const SIAC_GMAIL_REGISTRY_INVITE_MS_ = 24 * 60 * 60 * 1000;
// Independent lifetime quotas. Every recovery, including replacement of a
// lost secret, spends one slot. If it runs out and an admin cannot sign in,
// keep the pilot paused and require an explicitly approved migration; never
// recycle rows, quotas, identities or admission secrets.
const SIAC_GMAIL_REGISTRY_LANES_ = Object.freeze({
  ordinary: Object.freeze({ rows: 464, rowBytes: 40000 }),
  safety: Object.freeze({ rows: 16, rowBytes: 40000 }),
  recovery: Object.freeze({ rows: 16, rowBytes: 1536 }),
  terminal: Object.freeze({ rows: SIAC_GMAIL_REGISTRY_USERS_, rowBytes: 1024 }),
});`, `const SIAC_GMAIL_REGISTRY_USERS_ = 250;
const SIAC_GMAIL_REGISTRY_INVITE_MS_ = 24 * 60 * 60 * 1000;
const SIAC_GMAIL_REGISTRY_LANES_ = Object.freeze({
  ordinary: Object.freeze({ rows: 1500, rowBytes: 40000 }),
  safety: Object.freeze({ rows: 250, rowBytes: 40000 }),
  recovery: Object.freeze({ rows: 50, rowBytes: 1536 }),
  terminal: Object.freeze({ rows: SIAC_GMAIL_REGISTRY_USERS_, rowBytes: 1024 }),
});`],
      ['action-fields', `  observe: ['principalId', 'sub'], updateProfile: ['principalId', 'name'], excelRosterBatch: ['changes', 'receipt'],`,
        `  observe: ['principalId', 'sub'], autoBind: ['principalId', 'sub'],
  localBind: ['principalId'], recoveryRevoke: ['principalId'],
  updateProfile: ['principalId', 'name'], excelRosterBatch: ['changes', 'receipt'],
  inviteUser: ['email', 'fullName', 'areaId', 'grants'],
  updateUser43: ['principalId', 'fullName', 'areaId', 'grants'],
  founderBootstrap: ['email', 'fullName'],
  migrateFounder: ['email', 'fullName'],
  ownerTransferPropose: ['toPrincipalId', 'priorAdminMode'],
  ownerTransferCancel: ['reason'],
  ownerTransferAccept: ['confirmTransfer'],
  editorRecoverOwner: ['targetPrincipalId', 'reason'],`],
      ['mailbox-key-any-email', `function siacGmailMailboxKey_(email) {
  // The canonical OIDC helper rejects plus aliases and googlemail.com.
  // Dotted Gmail addresses remain exact for OIDC, but are one mailbox here.
  const canonical = siacGmailCanonicalEmail_(email);
  return canonical && canonical.replace(/\\./g, '');
}`, `function siacGmailMailboxKey_(email) {
  const canonical = siacGmailCanonicalEmail_(email);
  if (!canonical) return null;
  if (canonical.endsWith('@gmail.com')) return canonical.replace(/\\./g, '');
  return canonical;
}`],
      ['grant-owner-admin', `function siacGmailRegistryGrants_(grants) {
  if (!Array.isArray(grants) || grants.length > 24) siacGmailDeny_();
  const scopes = ['programId', 'reportId', 'sectionId'];
  const seen = new Set();
  return Array.from(grants, grant => {
    const role = grant?.role;
    const length = scopes.filter(key => siacGmailOwn_(grant ?? {}, key)).length;
    const allowed = role === 'admin' ? [0] : role === 'author' ? [3] : role === 'reviewer' ? [2] :
      role === 'reader' ? [1, 2, 3] : ['coordination', 'approver'].includes(role) ? [1, 2] : [];
    const expected = scopes.slice(0, length);
    if (!allowed.includes(length) || !siacGmailFields_(grant, ['role', ...expected])) siacGmailDeny_();
    const result = { role };
    for (const key of expected) {
      const value = grant[key];
      if (typeof value !== 'string' || !value.length || value.length > 160 || value !== value.trim() ||
          /[*\\x00-\\x1f\\x7f\\u2028\\u2029\\uD800-\\uDFFF]/u.test(value)) siacGmailDeny_();
      result[key] = value;
    }
    const signature = JSON.stringify(result);
    if (seen.has(signature)) siacGmailDeny_();
    seen.add(signature);
    return result;
  });
}`, `function siacGmailRegistryGrants_(grants) {
  if (!Array.isArray(grants) || grants.length > 24) siacGmailDeny_();
  const scopes = ['programId', 'reportId', 'sectionId'];
  const gestorCaps = ['assign', 'model', 'programs', 'reports', 'review', 'users'];
  const seen = new Set();
  return Array.from(grants, grant => {
    const role = grant?.role;
    if (role === 'gestor_planeacion') {
      const hasCaps = siacGmailOwn_(grant ?? {}, 'capabilities');
      if (!siacGmailFields_(grant, hasCaps ? ['role', 'capabilities'] : ['role'])) siacGmailDeny_();
      const result = { role };
      if (hasCaps) {
        if (!Array.isArray(grant.capabilities) || !grant.capabilities.length || grant.capabilities.length > gestorCaps.length) {
          siacGmailDeny_();
        }
        const caps = [];
        const capSeen = new Set();
        for (const cap of grant.capabilities) {
          if (typeof cap !== 'string' || !gestorCaps.includes(cap) || capSeen.has(cap)) siacGmailDeny_();
          capSeen.add(cap);
          caps.push(cap);
        }
        caps.sort();
        result.capabilities = caps;
      }
      const signature = JSON.stringify(result);
      if (seen.has(signature)) siacGmailDeny_();
      seen.add(signature);
      return result;
    }
    const length = scopes.filter(key => siacGmailOwn_(grant ?? {}, key)).length;
    const allowed = ['admin', 'owner_admin', 'superadministrador', 'superadmin_delegado'].includes(role) ? [0] :
      role === 'autor' ? [0, 1, 2, 3] :
      role === 'author' ? [3] :
      role === 'reviewer' ? [2] :
      (role === 'reader' || role === 'consultor') ? [1, 2, 3] :
      ['coordination', 'approver'].includes(role) ? [1, 2] : [];
    const expected = scopes.slice(0, length);
    if (!allowed.includes(length) || !siacGmailFields_(grant, ['role', ...expected])) siacGmailDeny_();
    const result = { role };
    for (const key of expected) {
      const value = grant[key];
      if (typeof value !== 'string' || !value.length || value.length > 160 || value !== value.trim() ||
          /[*\\x00-\\x1f\\x7f\\u2028\\u2029\\uD800-\\uDFFF]/u.test(value)) siacGmailDeny_();
      result[key] = value;
    }
    const signature = JSON.stringify(result);
    if (seen.has(signature)) siacGmailDeny_();
    seen.add(signature);
    return result;
  });
}`],
      ['registry-founder-helpers', `  const owner = siacGmailMailboxKey_(deps.ownerEmail);
  if (!owner) siacGmailDeny_();
  const isAdmin = p => p?.active === true && p.grants.some(grant => grant.role === 'admin');`,
        `  const owner = siacGmailMailboxKey_(deps.ownerEmail);
  if (!owner) siacGmailDeny_();
  if (deps.founderEmail !== undefined && deps.founderEmail !== null &&
      siacGmailCanonicalEmail_(deps.founderEmail) !== deps.founderEmail) siacGmailDeny_();
  const founderMailbox = deps.founderEmail ? siacGmailMailboxKey_(deps.founderEmail) : null;
  const isOwnerAdmin = p => p?.active === true && p.grants.some(grant => grant.role === 'owner_admin' || grant.role === 'superadministrador');
  const isAdmin = p => p?.active === true && p.grants.some(grant =>
    ['admin', 'owner_admin', 'superadministrador', 'superadmin_delegado', 'gestor_planeacion'].includes(grant.role));
  const canManageUsers = p => siac44HasCap_(p, 'users');
  const hasDelegatedSuperadmin = grants => grants?.some(grant => grant.role === 'superadmin_delegado');
  const hasOwnerAdminRole = grants => Array.isArray(grants) && grants.some(grant =>
    grant.role === 'owner_admin' || grant.role === 'superadministrador');`],
      ['input-fields', `      if (field === 'email') {
        const email = siacGmailCanonicalEmail_(value);
        if (!email || siacGmailMailboxKey_(email) === owner) siacGmailDeny_();
        input.email = email;
      } else if (field === 'name') {
        input.name = siac42PlanningName_(value);`,
      `      if (field === 'email') {
        const email = siacGmailCanonicalEmail_(value);
        if (action === 'founderBootstrap' || action === 'migrateFounder') {
          if (!email || !founderMailbox || siacGmailMailboxKey_(email) !== founderMailbox) siacGmailDeny_();
        } else {
          if (!email || siacGmailMailboxKey_(email) === owner) siacGmailDeny_();
        }
        input.email = email;
      } else if (field === 'name' || field === 'fullName') {
        input[field] = siac42PlanningName_(value);
      } else if (field === 'areaId') {
        input.areaId = siac43ValidAreaId_(value);
      } else if (field === 'priorAdminMode') {
        if (value !== 'keep_admin' && value !== 'demote_none') siacGmailDeny_();
        input.priorAdminMode = value;
      } else if (field === 'confirmTransfer') {
        if (value !== true) siacGmailDeny_();
        input.confirmTransfer = true;
      } else if (field === 'reason') {
        if (typeof value !== 'string' || !siacPlainText_(value, 500)) siacGmailDeny_();
        const trimmed = value.trim();
        if (action === 'editorRecoverOwner' && !trimmed) siacGmailDeny_();
        input.reason = trimmed;`],
      ['check-authority-43', `  function checkAuthority(view, actor, epoch, action) {
    if (['bootstrapInvite', 'bootstrapBind', 'bootstrapCancel'].includes(action)) {
      if (view.bootstrapped || actor !== 'editor' || epoch !== null) siacGmailDeny_();
    } else if (action === 'recoverAdminAdmission') {
      if (!view.bootstrapped || actor !== 'editor' || epoch !== null) siacGmailDeny_();
    } else if (action === 'observe') {
      if (actor !== 'oidc' || epoch !== null) siacGmailDeny_();
    } else {
      const administrator = view.principals.get(actor);
      if (!isAdmin(administrator) || administrator.epoch !== epoch) siacGmailDeny_();
    }
  }`, `  function checkAuthority(view, actor, epoch, action, input) {
    if (['bootstrapInvite', 'bootstrapBind', 'bootstrapCancel'].includes(action)) {
      if (view.bootstrapped || view.ownerAdminId !== null || actor !== 'editor' || epoch !== null) siacGmailDeny_();
    } else if (action === 'founderBootstrap') {
      if (view.bootstrapped || view.ownerAdminId !== null || actor !== 'editor' || epoch !== null) siacGmailDeny_();
    } else if (action === 'migrateFounder') {
      if (!view.bootstrapped || view.ownerAdminId !== null || actor !== 'editor' || epoch !== null) siacGmailDeny_();
    } else if (action === 'editorRecoverOwner') {
      if (!view.bootstrapped || !view.ownerAdminId || actor !== 'editor' || epoch !== null) siacGmailDeny_();
    } else if (action === 'recoverAdminAdmission') {
      if (!view.bootstrapped || actor !== 'editor' || epoch !== null) siacGmailDeny_();
    } else if (action === 'observe' || action === 'autoBind') {
      if (actor !== 'oidc' || epoch !== null) siacGmailDeny_();
    } else if (action === 'localBind' || action === 'recoveryRevoke') {
      if (actor !== 'localAuth' || epoch !== null) siacGmailDeny_();
    } else if (action === 'ownerTransferPropose' || action === 'ownerTransferCancel') {
      const ownerAdmin = view.principals.get(actor);
      if (!isOwnerAdmin(ownerAdmin) || ownerAdmin.id !== view.ownerAdminId || ownerAdmin.epoch !== epoch) siacGmailDeny_();
    } else if (action === 'ownerTransferAccept') {
      const recipient = view.principals.get(actor);
      if (!view.ownershipTransfer || actor !== view.ownershipTransfer.toPrincipalId ||
          recipient?.status !== 'bound' || recipient?.active !== true || recipient.epoch !== epoch) siacGmailDeny_();
    } else {
      const administrator = view.principals.get(actor);
      if (!canManageUsers(administrator) || administrator.epoch !== epoch) siacGmailDeny_();
      const actorIsOwner = view.ownerAdminId === null ? isAdmin(administrator) : (isOwnerAdmin(administrator) && administrator.id === view.ownerAdminId);
      const actorIsTitular = actorIsOwner && view.ownerAdminId === administrator.id;
      const target = view.principals.get(input?.principalId);
      const targetGrants = target?.status === 'pending' ? target.intendedGrants : target?.grants;
      if (!actorIsTitular && (hasDelegatedSuperadmin(input?.grants) ||
          (['setGrants', 'updateUser43', 'suspend', 'restore', 'revoke'].includes(action) && hasDelegatedSuperadmin(targetGrants)))) {
        siacGmailDeny_();
      }
      if (action === 'inviteUser') {
        if (hasOwnerAdminRole(input?.grants)) siacGmailDeny_();
      } else if (action === 'setGrants') {
        const target = view.principals.get(input?.principalId);
        if (!target) siacGmailDeny_();
        const targetGrants = target.status === 'pending' ? (target.intendedGrants ?? []) : (target.grants ?? []);
        if (target.id === view.ownerAdminId || hasOwnerAdminRole(targetGrants) || hasOwnerAdminRole(input?.grants)) siacGmailDeny_();
      } else if (action === 'updateUser43') {
        const target = view.principals.get(input?.principalId);
        if (!target) siacGmailDeny_();
        const targetGrants = target.status === 'pending' ? (target.intendedGrants ?? []) : (target.grants ?? []);
        if (target.id === view.ownerAdminId || hasOwnerAdminRole(targetGrants)) {
          if (!actorIsOwner || target.id !== administrator.id) siacGmailDeny_();
          if (!hasOwnerAdminRole(input?.grants)) siacGmailDeny_();
        } else {
          if (hasOwnerAdminRole(input?.grants)) siacGmailDeny_();
        }
      } else if (['suspend', 'restore', 'revoke'].includes(action)) {
        const target = view.principals.get(input?.principalId);
        if (!target) siacGmailDeny_();
        const targetGrants = target.status === 'pending' ? (target.intendedGrants ?? []) : (target.grants ?? []);
        if (target.id === view.ownerAdminId || hasOwnerAdminRole(targetGrants)) siacGmailDeny_();
      }
    }
  }`],
      ['lane-43', `  function laneFor(view, action, input) {
    if (action === 'revoke' || action === 'bootstrapCancel') return 'terminal';
    if (action === 'recoverAdminAdmission') return 'recovery';
    if (['suspend', 'restore', 'bootstrapBind'].includes(action) ||
        (action === 'bootstrapInvite' && !view.candidate) ||
        (action === 'observe' && !view.bootstrapped && view.candidate === input.principalId)) return 'safety';
    if (action === 'setGrants') {
      const existing = view.principals.get(input.principalId)?.grants;`,
        `  function laneFor(view, action, input) {
    if (action === 'revoke' || action === 'bootstrapCancel') return 'terminal';
    if (action === 'recoverAdminAdmission' || action === 'editorRecoverOwner' || action === 'recoveryRevoke') return 'recovery';
    if (['suspend', 'restore', 'bootstrapBind', 'founderBootstrap', 'migrateFounder',
         'ownerTransferPropose', 'ownerTransferCancel', 'ownerTransferAccept'].includes(action) ||
        (action === 'bootstrapInvite' && !view.candidate) ||
        (action === 'observe' && !view.bootstrapped && view.candidate === input.principalId) ||
        ((action === 'autoBind' || action === 'localBind') && view.principals.get(input.principalId)?.founderCandidate === true)) return 'safety';
    if (action === 'setGrants') {
      const target = view.principals.get(input.principalId);
      const existing = target?.status === 'pending' ? target?.intendedGrants : target?.grants;`],
      ['new-principal-fields', `    const p = { id, email, journalActorKey: \`\${id.toLowerCase()}@actors.siac.invalid\`,
      status: 'pending', active: false, epoch: 0, version: 0, name: '', observation: null, identity: null, grants: [], intendedGrants: [], admission: null };`,
      `    const p = { id, email, journalActorKey: \`\${id.toLowerCase()}@actors.siac.invalid\`,
      status: 'pending', active: false, epoch: 0, version: 0, name: '', fullName: '', areaId: '', invitedByAdmin: false,
      founderCandidate: false, boundLocal: false, observation: null, identity: null, grants: [], intendedGrants: [], admission: null };`],
      ['apply-setup-flags', `    checkAuthority(view, actor, epoch, action);
    const create = action === 'preregister' || action === 'bootstrapInvite';
    const recovery = action === 'recoverAdminAdmission';
    const issue = action === 'issueAdmission' || action === 'bootstrapInvite' || recovery;
    // The authenticated storage label is checked against business semantics;
    // changing it cannot move a mutation into a less-used lane.
    const lane = laneFor(view, action, input);
    if (event.lane !== lane || view.laneRows[lane] >= SIAC_GMAIL_REGISTRY_LANES_[lane].rows) siacGmailDeny_();
    const fields = action === 'excelRosterBatch' ? ['createdIds', 'actorEpoch'] :
      [...(create ? ['principalId'] : []), ...(issue ? ['hash', 'expiresAt'] : [])];
    if (!siacGmailFields_(data, fields)) siacGmailDeny_();
    let p = view.principals.get(input.principalId);
    if (create) {
      if (action === 'bootstrapInvite' && view.candidate) {
        p = view.principals.get(view.candidate);
        if (data.principalId !== p.id || input.email !== p.email) siacGmailDeny_();
      } else {
        p = newPrincipal(view, data.principalId, input.email);
        if (action === 'bootstrapInvite') view.candidate = p.id;
      }
    }
    if (action === 'excelRosterBatch') {
      if (typeof siac42ExcelRegistryApply_ !== 'function') siacGmailDeny_();
      siac42ExcelRegistryApply_(view, event, { newPrincipal, owner, isAdmin });`,
        `    checkAuthority(view, actor, epoch, action, input);
    const migrateCreates = action === 'migrateFounder' && siacGmailOwn_(data, 'principalId');
    if (action === 'migrateFounder' && (migrateCreates ? view.mailboxes.has(founderMailbox) : !view.mailboxes.has(founderMailbox))) {
      siacGmailDeny_();
    }
    const create = action === 'preregister' || action === 'bootstrapInvite' || action === 'inviteUser' ||
      action === 'founderBootstrap' || migrateCreates;
    const recovery = action === 'recoverAdminAdmission';
    const issue = action === 'issueAdmission' || action === 'bootstrapInvite' || recovery;
    // The authenticated storage label is checked against business semantics;
    // changing it cannot move a mutation into a less-used lane.
    const lane = laneFor(view, action, input);
    if (event.lane !== lane || view.laneRows[lane] >= SIAC_GMAIL_REGISTRY_LANES_[lane].rows) siacGmailDeny_();
    const fields = action === 'excelRosterBatch' ? ['createdIds', 'actorEpoch'] :
      [...(create ? ['principalId'] : []), ...(issue ? ['hash', 'expiresAt'] : [])];
    if (!siacGmailFields_(data, fields)) siacGmailDeny_();
    let p = action === 'migrateFounder' && !migrateCreates ? view.principals.get(view.mailboxes.get(founderMailbox)) :
      action === 'ownerTransferPropose' ? view.principals.get(input.toPrincipalId) :
      action === 'ownerTransferCancel' ? view.principals.get(view.ownershipTransfer?.toPrincipalId ?? actor) :
      action === 'ownerTransferAccept' ? view.principals.get(actor) :
      action === 'editorRecoverOwner' ? view.principals.get(input.targetPrincipalId) :
      view.principals.get(input.principalId);
    if (create) {
      if (action === 'bootstrapInvite' && view.candidate) {
        p = view.principals.get(view.candidate);
        if (data.principalId !== p.id || input.email !== p.email) siacGmailDeny_();
      } else {
        p = newPrincipal(view, data.principalId, input.email);
        if (action === 'bootstrapInvite') view.candidate = p.id;
      }
    }
    if (action === 'excelRosterBatch') {
      if (typeof siac42ExcelRegistryApply_ !== 'function') siacGmailDeny_();
      siac42ExcelRegistryApply_(view, event, { newPrincipal, owner, isAdmin, isOwnerAdmin });`],
      ['apply-actions', `    } else if (action === 'observe') {
      if (p.status !== 'pending' || !live(p, at) || p.observation || view.subjects.has(input.sub)) siacGmailDeny_();
      p.observation = { issuer, sub: input.sub, at };
      view.subjects.set(input.sub, p.id); // Permanent reservation, even on revocation.
    } else if (action === 'bind' || action === 'bootstrapBind') {
      if (p.status !== 'pending' || p.observation?.sub !== input.sub ||
          (action === 'bootstrapBind' && view.candidate !== p.id)) siacGmailDeny_();
      p.identity = { issuer, sub: input.sub };
      p.status = 'bound';
      p.active = true;
      p.epoch++;
      if (action === 'bootstrapBind') {
        p.grants = [{ role: 'admin' }];
        view.bootstrapped = true;
      } else if (p.intendedGrants?.length) {
        p.grants = p.intendedGrants.map(grant => ({ ...grant }));
        p.intendedGrants = [];
      }
    } else if (action === 'updateProfile') {
      if (!['pending', 'bound'].includes(p.status)) siacGmailDeny_();
      p.name = input.name;
    } else if (action === 'setGrants') {
      if (!p.active) siacGmailDeny_();
      p.grants = input.grants;
      p.epoch++;`, `    } else if (action === 'founderBootstrap') {
      p.name = input.fullName;
      p.fullName = input.fullName;
      p.invitedByAdmin = true;
      p.founderCandidate = true;
      p.intendedGrants = [{ role: 'owner_admin' }];
      view.ownerAdminId = p.id;
    } else if (action === 'migrateFounder') {
      if (migrateCreates) {
        p.name = input.fullName;
        p.fullName = input.fullName;
        p.invitedByAdmin = true;
        p.founderCandidate = true;
        p.intendedGrants = [{ role: 'owner_admin' }];
        view.ownerAdminId = p.id;
      } else if (p.status === 'bound') {
        if (p.active !== true) siacGmailDeny_();
        p.founderCandidate = true;
        p.fullName = p.fullName || input.fullName;
        p.name = p.name || input.fullName;
        p.grants = [{ role: 'owner_admin' }, ...p.grants.filter(g => g.role !== 'admin' && g.role !== 'owner_admin')];
        p.epoch++;
        view.ownerAdminId = p.id;
      } else if (p.status === 'pending') {
        p.invitedByAdmin = true;
        p.founderCandidate = true;
        p.fullName = p.fullName || input.fullName;
        p.name = p.name || input.fullName;
        p.intendedGrants = [{ role: 'owner_admin' },
          ...(p.intendedGrants ?? []).filter(g => g.role !== 'admin' && g.role !== 'owner_admin')];
        view.ownerAdminId = p.id;
      } else {
        siacGmailDeny_();
      }
    } else if (action === 'inviteUser') {
      p.name = input.fullName;
      p.fullName = input.fullName;
      p.areaId = input.areaId;
      p.invitedByAdmin = true;
      p.intendedGrants = input.grants.map(grant => ({ ...grant }));
    } else if (action === 'observe') {
      if (p.status !== 'pending' || !live(p, at) || p.observation || view.subjects.has(input.sub)) siacGmailDeny_();
      p.observation = { issuer, sub: input.sub, at };
      view.subjects.set(input.sub, p.id); // Permanent reservation, even on revocation.
    } else if (action === 'autoBind') {
      if (p.status === 'bound' && p.active === true && !p.identity && !view.subjects.has(input.sub)) {
        if (siacGmailMailboxKey_(p.email) === owner && (founderMailbox !== owner || p.founderCandidate !== true)) {
          siacGmailDeny_();
        }
        p.observation = { issuer, sub: input.sub, at };
        view.subjects.set(input.sub, p.id);
        p.identity = { issuer, sub: input.sub };
        p.epoch++;
      } else {
        if (p.status !== 'pending' || p.invitedByAdmin !== true || view.candidate === p.id ||
            p.observation || view.subjects.has(input.sub)) siacGmailDeny_();
        if (siacGmailMailboxKey_(p.email) === owner && (founderMailbox !== owner || p.founderCandidate !== true)) {
          siacGmailDeny_();
        }
        p.observation = { issuer, sub: input.sub, at };
        view.subjects.set(input.sub, p.id);
        p.identity = { issuer, sub: input.sub };
        p.status = 'bound';
        p.active = true;
        p.epoch++;
        if (p.founderCandidate === true) {
          if (!view.bootstrapped) view.bootstrapped = true;
          p.grants = [{ role: 'owner_admin' },
            ...(p.intendedGrants ?? []).filter(g => g.role !== 'admin' && g.role !== 'owner_admin')];
          p.intendedGrants = [];
          view.ownerAdminId = p.id;
        } else if (p.intendedGrants?.length) {
          p.grants = p.intendedGrants.map(grant => ({ ...grant }));
          p.intendedGrants = [];
        }
      }
    } else if (action === 'localBind') {
      if (p.status !== 'pending' || p.invitedByAdmin !== true || view.candidate === p.id) siacGmailDeny_();
      if (siacGmailMailboxKey_(p.email) === owner && (founderMailbox !== owner || p.founderCandidate !== true)) {
        siacGmailDeny_();
      }
      p.boundLocal = true;
      p.status = 'bound';
      p.active = true;
      p.epoch++;
      if (p.founderCandidate === true) {
        if (!view.bootstrapped) view.bootstrapped = true;
        p.grants = [{ role: 'owner_admin' },
          ...(p.intendedGrants ?? []).filter(g => g.role !== 'admin' && g.role !== 'owner_admin')];
        p.intendedGrants = [];
        view.ownerAdminId = p.id;
      } else if (p.intendedGrants?.length) {
        p.grants = p.intendedGrants.map(grant => ({ ...grant }));
        p.intendedGrants = [];
      }
    } else if (action === 'recoveryRevoke') {
      if (p.status !== 'bound' || p.active !== true || isAdmin(p)) siacGmailDeny_();
      p.epoch++;
    } else if (action === 'bind' || action === 'bootstrapBind') {
      if (p.status !== 'pending' || p.observation?.sub !== input.sub ||
          (action === 'bootstrapBind' && view.candidate !== p.id)) siacGmailDeny_();
      p.identity = { issuer, sub: input.sub };
      p.status = 'bound';
      p.active = true;
      p.epoch++;
      if (action === 'bootstrapBind') {
        p.grants = [{ role: 'admin' }];
        view.bootstrapped = true;
      } else if (p.intendedGrants?.length) {
        p.grants = p.intendedGrants.map(grant => ({ ...grant }));
        p.intendedGrants = [];
      }
    } else if (action === 'updateProfile') {
      if (!['pending', 'bound'].includes(p.status)) siacGmailDeny_();
      p.name = input.name;
      p.fullName = input.name;
    } else if (action === 'updateUser43') {
      if (!['pending', 'bound'].includes(p.status)) siacGmailDeny_();
      p.name = input.fullName;
      p.fullName = input.fullName;
      p.areaId = input.areaId;
      if (p.status === 'pending') {
        if (JSON.stringify(p.intendedGrants ?? []) !== JSON.stringify(input.grants)) {
          p.intendedGrants = input.grants.map(grant => ({ ...grant }));
          p.epoch++;
        }
      } else if (JSON.stringify(p.grants) !== JSON.stringify(input.grants)) {
        p.grants = input.grants.map(grant => ({ ...grant }));
        p.epoch++;
      }
    } else if (action === 'setGrants') {
      if (p.status === 'pending') {
        p.intendedGrants = input.grants;
        p.epoch++;
      } else if (p.active) {
        p.grants = input.grants;
        p.epoch++;
      } else {
        siacGmailDeny_();
      }
    } else if (action === 'ownerTransferPropose') {
      if (view.ownershipTransfer !== null || input.toPrincipalId === actor) siacGmailDeny_();
      if (p.status !== 'bound' || p.active !== true || !p.identity?.sub) siacGmailDeny_();
      view.ownershipTransfer = {
        requestId: id, fromPrincipalId: actor, toPrincipalId: p.id,
        priorAdminMode: input.priorAdminMode, proposedAt: at, expiresAt: at + 72 * 3600000,
      };
    } else if (action === 'ownerTransferCancel') {
      if (view.ownershipTransfer === null) siacGmailDeny_();
      view.transferHistory.push({
        requestId: id,
        fromPrincipalId: view.ownershipTransfer.fromPrincipalId,
        toPrincipalId: view.ownershipTransfer.toPrincipalId,
        decision: 'cancelled',
        at,
      });
      view.ownershipTransfer = null;
    } else if (action === 'ownerTransferAccept') {
      if (!view.ownershipTransfer || at >= view.ownershipTransfer.expiresAt || input.confirmTransfer !== true) siacGmailDeny_();
      const fromP = view.principals.get(view.ownershipTransfer.fromPrincipalId);
      if (!fromP || p.status !== 'bound' || p.active !== true || !p.identity?.sub) siacGmailDeny_();
      p.grants = [{ role: 'owner_admin' }, ...p.grants.filter(g => !['admin', 'owner_admin', 'superadmin_delegado'].includes(g.role))];
      p.epoch++;
      fromP.grants = view.ownershipTransfer.priorAdminMode === 'keep_admin'
        ? [{ role: 'admin' }, ...fromP.grants.filter(g => g.role !== 'admin' && g.role !== 'owner_admin')]
        : fromP.grants.filter(g => g.role !== 'admin' && g.role !== 'owner_admin');
      fromP.epoch++;
      fromP.version = (fromP.version ?? 0) + 1;
      view.transferHistory.push({
        requestId: id,
        fromPrincipalId: view.ownershipTransfer.fromPrincipalId,
        toPrincipalId: view.ownershipTransfer.toPrincipalId,
        decision: 'accepted',
        at,
      });
      view.ownerAdminId = p.id;
      view.ownershipTransfer = null;
    } else if (action === 'editorRecoverOwner') {
      const prev = view.principals.get(view.ownerAdminId);
      if (!prev || p.status !== 'bound' || p.active !== true || !p.identity?.sub || p.id === view.ownerAdminId) siacGmailDeny_();
      p.grants = [{ role: 'owner_admin' }, ...p.grants.filter(g => g.role !== 'admin' && g.role !== 'owner_admin')];
      p.epoch++;
      const prevWasPending = prev.status === 'pending';
      prev.status = 'suspended';
      prev.active = false;
      prev.admission = null;
      if (prevWasPending) {
        prev.intendedGrants = [];
        prev.founderCandidate = false;
      }
      prev.grants = prev.grants.filter(g => g.role !== 'owner_admin');
      prev.epoch++;
      prev.version = (prev.version ?? 0) + 1;
      view.ownerAdminId = p.id;
      view.ownershipTransfer = null;`],
      ['restore-require-identity', `    } else if (action === 'restore') {
      if (p.status !== 'suspended') siacGmailDeny_();
      p.status = 'bound';
      p.active = true;
      p.epoch++;
    }`, `    } else if (action === 'restore') {
      if (p.status !== 'suspended' || (!p.identity?.sub && p.boundLocal !== true)) siacGmailDeny_();
      p.status = 'bound';
      p.active = true;
      p.epoch++;
    }`],
      ['apply-invariants-43', `    if (view.bootstrapped && ![...view.principals.values()].some(isAdmin)) siacGmailDeny_();`,
        `    if (view.bootstrapped && ![...view.principals.values()].some(isAdmin)) siacGmailDeny_();
    if (view.ownerAdminId !== null) {
      const owners = [...view.principals.values()].filter(isOwnerAdmin);
      const designated = view.principals.get(view.ownerAdminId);
      if (!designated || owners.length > 1) siacGmailDeny_();
      if (designated.status === 'pending') {
        if (owners.length !== 0 || designated.founderCandidate !== true ||
            !designated.intendedGrants?.some(g => g.role === 'owner_admin')) siacGmailDeny_();
      } else {
        if (owners.length !== 1 || owners[0].id !== view.ownerAdminId || ![...view.principals.values()].some(isAdmin)) {
          siacGmailDeny_();
        }
      }
    }`],
      ['state-owner-fields', `    const view = { principals: new Map(), mailboxes: new Map(), subjects: new Map(),
      admissionHashes: new Set(), receipts: new Map(), excelReceipts: new Map(), candidate: null, bootstrapped: false, lastAt: 0,`,
        `    const view = { principals: new Map(), mailboxes: new Map(), subjects: new Map(),
      admissionHashes: new Set(), receipts: new Map(), excelReceipts: new Map(), candidate: null, bootstrapped: false,
      ownerAdminId: null, ownershipTransfer: null, transferHistory: [], lastAt: 0,`],
      ['mutate-guard-and-replay', `    if (!requestIdOk(requestId) || !siacGmailOwn_(SIAC_GMAIL_REGISTRY_ACTION_FIELDS_, action) ||
        action === 'observe') siacGmailDeny_();
    const input = inputFor(action, raw);
    const isEditor = authority?.editor === true;
    if (isEditor) deps.requireEditor(store, action);
    const actor = isEditor ? 'editor' : authority?.id;
    const epoch = isEditor ? null : authority?.epoch;
    const view = state(store);
    checkAuthority(view, actor, epoch, action);
    const receipt = (saved, replayed) => ({ requestId, action, principalId: saved.principalId,
      ordinal: saved.ordinal, replayed });
    const prior = view.receipts.get(requestId);
    if (prior) {
      if (prior.actor !== actor || prior.epoch !== epoch || prior.action !== action ||
          JSON.stringify(prior.input) !== JSON.stringify(input)) siacGmailDeny_();
      return receipt(prior, true);
    }`, `    if (!requestIdOk(requestId) || !siacGmailOwn_(SIAC_GMAIL_REGISTRY_ACTION_FIELDS_, action) ||
        action === 'observe' || action === 'autoBind') siacGmailDeny_();
    const input = inputFor(action, raw);
    const isEditor = authority?.editor === true;
    const isLocalAuth = authority?.localAuth === true;
    if (isEditor) deps.requireEditor(store, action);
    if (isLocalAuth) deps.requireLocalAuth(store, action);
    const actor = isEditor ? 'editor' : isLocalAuth ? 'localAuth' : authority?.id;
    const epoch = isEditor || isLocalAuth ? null : authority?.epoch;
    const view = state(store);
    const receipt = (saved, replayed) => ({ requestId, action, principalId: saved.principalId,
      ordinal: saved.ordinal, replayed });
    const prior = view.receipts.get(requestId);
    if (prior) {
      if (prior.actor !== actor || prior.epoch !== epoch || prior.action !== action ||
          JSON.stringify(prior.input) !== JSON.stringify(input)) siacGmailDeny_();
      if (['founderBootstrap', 'migrateFounder', 'editorRecoverOwner'].includes(action)) {
        return receipt(prior, true);
      }
    }
    if ((action === 'founderBootstrap' || action === 'migrateFounder') && view.ownerAdminId !== null) {
      const existingOwner = view.principals.get(view.ownerAdminId);
      if (existingOwner && siacGmailMailboxKey_(existingOwner.email) === founderMailbox) {
        const matched = [...view.receipts.values()].find(r => r.action === action &&
          r.principalId === existingOwner.id && JSON.stringify(r.input) === JSON.stringify(input));
        if (matched) return receipt(matched, true);
      }
    }
    checkAuthority(view, actor, epoch, action, input);
    if (prior) return receipt(prior, true);`],
      ['mutate-create-pid', `    if (action === 'preregister' || action === 'bootstrapInvite') {`,
        `    if (action === 'preregister' || action === 'bootstrapInvite' || action === 'inviteUser' ||
        action === 'founderBootstrap' || (action === 'migrateFounder' && !view.mailboxes.has(founderMailbox))) {`],
      ['observe-direct', `  function observe(store, identity) {
    const email = siacGmailCanonicalEmail_(identity?.email);
    if (identity?.issuer !== issuer || !email || email !== identity.email ||
        siacGmailMailboxKey_(email) === owner || !siacGmailAscii_(identity.sub, 255)) return null;
    const view = state(store);
    const p = view.principals.get(view.mailboxes.get(siacGmailMailboxKey_(email)));
    if (!p || p.email !== email || !live(p, now())) return null;
    if (p.active) return p.identity?.sub === identity.sub ? readPrincipal(p) : null;
    if (p.observation || view.subjects.has(identity.sub)) return null;
    const random = deps.random('registry-observation');
    if (!siacGmailValue32_(random)) siacGmailDeny_();
    const at = now();
    if (!live(p, at)) return null;
    const input = { principalId: p.id, sub: identity.sub };
    const event = { id: \`oidc_\${random}\`, at, actor: 'oidc', epoch: null, action: 'observe', input,
      data: {}, lane: laneFor(view, 'observe', input) };
    const saved = apply(view, event);
    deps.append(store, saved.ordinal, event);
    return null; // A verified observation is not an authentication grant.
  }`, `  function observe(store, identity, options) {
    const email = siacGmailCanonicalEmail_(identity?.email);
    if (identity?.issuer !== issuer || !email || email !== identity.email ||
        !siacGmailAscii_(identity.sub, 255)) return null;
    const mailbox = siacGmailMailboxKey_(email);
    const view = state(store);
    const p = view.principals.get(view.mailboxes.get(mailbox));
    if (!p || p.email !== email) return null;
    if (mailbox === owner && !(options?.direct === true && founderMailbox === owner && p.founderCandidate === true)) {
      return null;
    }
    if (options?.direct === true) {
      if (p.status === 'revoked' || p.status === 'suspended') return null;
      if (p.status === 'bound') {
        if (p.active && p.identity?.sub === identity.sub) return readPrincipal(p);
        if (!p.active || p.identity || view.subjects.has(identity.sub)) return null;
      } else if (p.status !== 'pending' || p.invitedByAdmin !== true || view.candidate === p.id ||
          p.observation || view.subjects.has(identity.sub)) {
        return null;
      }
      const random = deps.random('registry-observation');
      if (!siacGmailValue32_(random)) siacGmailDeny_();
      const at = now();
      const input = { principalId: p.id, sub: identity.sub };
      const event = { id: \`oidc_\${random}\`, at, actor: 'oidc', epoch: null, action: 'autoBind', input,
        data: {}, lane: laneFor(view, 'autoBind', input) };
      const saved = apply(view, event);
      deps.append(store, saved.ordinal, event);
      return readPrincipal(view.principals.get(p.id));
    }
    if (!live(p, now())) return null;
    if (p.active) return p.identity?.sub === identity.sub ? readPrincipal(p) : null;
    if (p.observation || view.subjects.has(identity.sub)) return null;
    const random = deps.random('registry-observation');
    if (!siacGmailValue32_(random)) siacGmailDeny_();
    const at = now();
    if (!live(p, at)) return null;
    const input = { principalId: p.id, sub: identity.sub };
    const event = { id: \`oidc_\${random}\`, at, actor: 'oidc', epoch: null, action: 'observe', input,
      data: {}, lane: laneFor(view, 'observe', input) };
    const saved = apply(view, event);
    deps.append(store, saved.ordinal, event);
    return null; // A verified observation is not an authentication grant.
  }`],
    ]],

    ['GmailRegistrySheets.gs', [
      ['compatible-rowcount', `    const { sheetId } = candidate;
    if (!Number.isSafeInteger(sheetId) || sheetId < 0 || candidate.sheetType !== 'GRID' ||
        candidate.gridProperties?.rowCount !== cap + 1 || candidate.gridProperties.columnCount !== 2) siacGmailDeny_();
    // Head, rows and unique metadata fences from the same provider snapshot.
    const read = Sheets.Spreadsheets.get(spreadsheetId, {
      ranges: [\`\${title}!A1:B\${cap + 1}\`],`,
      `    const { sheetId } = candidate;
    const rowCount = candidate.gridProperties?.rowCount;
    if (!Number.isSafeInteger(sheetId) || sheetId < 0 || candidate.sheetType !== 'GRID' ||
        (rowCount !== cap + 1 && rowCount !== 513) || candidate.gridProperties.columnCount !== 2) siacGmailDeny_();
    const rowCap = rowCount - 1;
    // Head, rows and unique metadata fences from the same provider snapshot.
    const read = Sheets.Spreadsheets.get(spreadsheetId, {
      ranges: [\`\${title}!A1:B\${rowCount}\`],`],
      ['snapshot-rowcap', `    if (!header || header.length !== 2 || rows.length > cap || header[0] !== String(rows.length)) siacGmailDeny_();`,
        `    if (!header || header.length !== 2 || rows.length > rowCap || header[0] !== String(rows.length)) siacGmailDeny_();`],
      ['snapshot-result', `    const result = { sheetId, tags, events, usage };`,
        `    const result = { sheetId, rowCap, tags, events, usage };`],
      ['append-rowcap', `    if (ordinal !== s.events.length + 1 || ordinal > cap) siacGmailDeny_();`,
        `    if (ordinal !== s.events.length + 1 || ordinal > s.rowCap) siacGmailDeny_();`],
      ['upgrade-grid', `  return Object.freeze({ read: () => checked().events, status: () => {
    const { sheetId, events } = checked();
    return { sheetId, ordinal: events.length };
  }, append, initialize, confirm });`, `  function upgradeGrid() {
    const discovery = discover();
    const candidate = find(discovery.sheets);
    if (!candidate || !Number.isSafeInteger(candidate.sheetId) || candidate.sheetId < 0 ||
        candidate.sheetType !== 'GRID' || candidate.gridProperties?.columnCount !== 2) {
      siacGmailDeny_();
    }
    const rowCount = candidate.gridProperties?.rowCount;
    if (rowCount === cap + 1) {
      checked();
      return { status: 'already_upgraded', rows: cap + 1 };
    }
    if (rowCount === 513) {
      checked();
      const reply = Sheets.Spreadsheets.batchUpdate({
        requests: [{
          appendDimension: {
            sheetId: candidate.sheetId,
            dimension: 'ROWS',
            length: cap + 1 - 513,
          },
        }],
      }, spreadsheetId);
      if (reply?.replies?.length !== 1) siacGmailDeny_();
      return { status: 'upgraded', from: 513, to: cap + 1 };
    }
    siacGmailDeny_();
  }

  return Object.freeze({ read: () => checked().events, status: () => {
    const { sheetId, events } = checked();
    return { sheetId, ordinal: events.length };
  }, append, initialize, confirm, upgradeGrid });`],
    ]],

    ['GmailPolicy.gs', [
      ['report-grant-ref-port', `function siacGmailGrant_(p, role, programId, reportId, sectionId) {`,
        `function siacGmailGrant_(p, role, programId, reportId, sectionId, reportRef) {`],
      ['report-grant-ref-match', `    return grant.programId === programId &&`,
        `    return (reportRef === undefined ? grant.programId === programId : siac43ReportGrantMatches_(reportRef, grant)) &&`],
      ['report-grant-ref-entry', `function siacGmailForReport_(entry, p, role, sectionId) {
  return siacGmailGrant_(p, role, entry.report.programId, entry.report.id, sectionId);
}`, `function siacGmailForReport_(entry, p, role, sectionId, reportRef) {
  if (reportRef !== undefined && reportRef?.entry !== entry) return false;
  return siacGmailGrant_(p, role, entry.report.programId, entry.report.id, sectionId, reportRef);
}`],
      ['grant-owner-admin', `  return p.grants.some(grant => {
    if (grant.role !== role) return false;`,
        `  return p.grants.some(grant => {
    if (role === 'admin') {
      return siac44HasPlanningAdministrationGrant_(grant);
    }
    if (role === 'owner_admin') {
      if (grant.role !== 'owner_admin' && grant.role !== 'superadministrador') return false;
      return !siacOwn_(grant, 'programId') && !siacOwn_(grant, 'reportId') && !siacOwn_(grant, 'sectionId');
    }
    if (grant.role === 'autor' && role === 'author') {
      if (grant.programId === undefined) return true;
      return (reportRef === undefined ? grant.programId === programId : siac43ReportGrantMatches_(reportRef, grant)) &&
        (grant.reportId === undefined || grant.reportId === reportId) &&
        (grant.sectionId === undefined || grant.sectionId === sectionId);
    }
    const matchRole = grant.role === role || (role === 'reader' && grant.role === 'consultor');
    if (!matchRole) return false;`],
      ['reviewer-gestor-cap', `function siacGmailReviewer_(entry, p) {
  return siacGmailForReport_(entry, p, 'reviewer') && entry.workflow?.reviewerEmail === p.journalActorKey;
}`, `function siacGmailReviewer_(entry, p) {
  const canReview = siacGmailForReport_(entry, p, 'reviewer') ||
    (typeof siac44HasCap_ === 'function' && siac44HasCap_(p, 'review'));
  return canReview && entry.workflow?.reviewerEmail === p.journalActorKey;
}`],
      ['read-scope-admin', `  const fullRole = siacGmailForReport_(entry, p, 'coordination') ? 'coordination' :`,
        `  const hasCap = cap => (typeof siac44HasCap_ === 'function' ? siac44HasCap_(p, cap) : siacGmailGrant_(p, 'admin'));
  const fullRole = (siacGmailForReport_(entry, p, 'coordination', undefined, reportRef) ||
    hasCap('reports') || hasCap('assign') || hasCap('review') || siacGmailGrant_(p, 'owner_admin')) ? 'coordination' :`],
      ['read-scope-ref-port', `function siacGmailReadScope_(entry, p, edition, frozen) {
  if (frozen && !edition?.snapshot) return null;`,
        `function siacGmailReadScope_(entry, p, edition, frozen, reportRef) {
  if (reportRef !== undefined && reportRef?.entry !== entry) return null;
  if (frozen && !edition?.snapshot) return null;`],
      ['read-scope-ref-entitlements', `      siacGmailMayApprove_(entry, edition, p) ? 'approver' :
    frozen && siacGmailApproved_(edition) && siacGmailForReport_(entry, p, 'reader') ? 'reader' : null;
  return siac42HierarchyScope_(entry, p, edition, { frozen, fullRole });`,
        `      siacGmailMayApprove_(entry, edition, p, reportRef) ? 'approver' :
    ((frozen && siacGmailApproved_(edition) && siacGmailForReport_(entry, p, 'reader', undefined, reportRef)) ||
      siacGmailForReport_(entry, p, 'consultor', undefined, reportRef)) ? 'reader' : null;
  return siac42HierarchyScope_(entry, p, edition, { frozen, fullRole, reportRef });`],
      ['may-approve-ref-port', `function siacGmailMayApprove_(entry, edition, p) {
  return siacGmailForReport_(entry, p, 'approver') && siacGmailMayDecide_(entry, edition, p) &&`,
        `function siacGmailMayApprove_(entry, edition, p, reportRef) {
  return (siacGmailForReport_(entry, p, 'approver', undefined, reportRef) ||
    (typeof siac44HasCap_ === 'function' && siac44HasCap_(p, 'review'))) && siacGmailMayDecide_(entry, edition, p) &&`],
      ['roster-approver-gestor', `    if ((reviewer || isSubmit) && !authors?.has(p.journalActorKey) && siacGmailForReport_(entry, p, 'approver')) {`,
        `    if ((reviewer || isSubmit) && !authors?.has(p.journalActorKey) &&
        (siacGmailForReport_(entry, p, 'approver') || (typeof siac44HasCap_ === 'function' && siac44HasCap_(p, 'review')))) {`],
      ['report-view-exclude-archived', `function siacGmailReportView_(entry, p, payload = {}) {
  const wf = entry.workflow, current = wf && siacWorkflowCurrent_(wf);`,
        `function siacGmailReportView_(entry, p, payload = {}, reportRef) {
  if (entry?.report?.archived === true) siacNotFound_();
  if (reportRef !== undefined && (reportRef?.entry !== entry ||
      (payload.reportId !== undefined && payload.reportId !== entry.report.id) ||
      (payload.programId !== undefined && payload.programId !== reportRef.sealedId && payload.programId !== reportRef.publicId))) {
    siacNotFound_();
  }
  const wf = entry.workflow, current = wf && siacWorkflowCurrent_(wf);`],
      ['report-view-ref-selected', `    scope = siacGmailReadScope_(entry, p, edition, frozen);`,
        `    scope = siacGmailReadScope_(entry, p, edition, frozen, reportRef);`],
      ['report-view-ref-live', `    scope = siacGmailReadScope_(entry, p, current, false);`,
        `    scope = siacGmailReadScope_(entry, p, current, false, reportRef);`],
      ['report-view-ref-frozen', `      scope = siacGmailReadScope_(entry, p, edition, true);`,
        `      scope = siacGmailReadScope_(entry, p, edition, true, reportRef);`],
      ['report-view-partial-never-exports', `    scope.fullRole = null; // Requested view is partial, independent of the participant's broader grant.`,
        `    scope.fullRole = null; // Requested view is partial, independent of the participant's broader grant.
    scope.canExport = false;`],
      ['block-create-program-gateway', `  if (['registryList', 'registryMutate', 'createProgram', 'syncPrograms'].includes(action)) {
    if (!siacGmailGrant_(principal, 'admin')) siacNotFound_();
    return { actor: actor('coordinator') };
  }`,
        `  if (action === 'createProgram') {
    if (!siacGmailGrant_(principal, 'admin')) siacNotFound_();
    siacFail_('FORBIDDEN', 'La creación de programas requiere solicitud y doble autorización de Planeación.');
  }
  if (['registryList', 'registryMutate', 'syncPrograms'].includes(action)) {
    if (!siacGmailGrant_(principal, 'admin')) siacNotFound_();
    return { actor: actor('coordinator') };
  }`],
      ['eligible-reviewers-gestor', `function siacGmailEligibleReviewers_(entry, registry, edition, authors = siacGmailAttachAuthors_(entry, edition)) {
  const sections = edition ? edition.snapshot.sections : entry.sections;
  return [...registry.principals.values()].filter(p => siacGmailForReport_(entry, p, 'reviewer') &&
    !authors.has(p.journalActorKey) && ![...sections.values()].some(section =>
      siacWorkflowAssignees_(section).includes(p.journalActorKey)));
}`, `function siacGmailEligibleReviewers_(entry, registry, edition, authors = siacGmailAttachAuthors_(entry, edition)) {
  const sections = edition ? edition.snapshot.sections : entry.sections;
  return [...registry.principals.values()].filter(p =>
    (siacGmailForReport_(entry, p, 'reviewer') ||
      (typeof siac44HasCap_ === 'function' && siac44HasCap_(p, 'review'))) &&
    !authors.has(p.journalActorKey) && ![...sections.values()].some(section =>
      siacWorkflowAssignees_(section).includes(p.journalActorKey)));
}`],
      ['create-report-admin', `    if (!state.programs.has(id) || !siacGmailGrant_(principal, 'coordination', id)) siacNotFound_();`,
        `    const canRep = typeof siac44HasCap_ === 'function' ? siac44HasCap_(principal, 'reports') : siacGmailGrant_(principal, 'admin');
    if (!state.programs.has(id) || state.programs.get(id)?.archived === true || !(canRep || siacGmailGrant_(principal, 'coordination', id))) siacNotFound_();`],
      ['authorize-exclude-archived', `  const entry = siacReport_(state, payload);
  const { programId, id: reportId } = entry.report;
  if (!state.programs.has(programId) || (payload.programId !== undefined && payload.programId !== programId)) siacNotFound_();`,
        `  const entry = siacReport_(state, payload);
  if (entry.report.archived === true) siacNotFound_();
  const { programId, id: reportId } = entry.report;
  if (!state.programs.has(programId) || state.programs.get(programId)?.archived === true || (payload.programId !== undefined && payload.programId !== programId)) siacNotFound_();`],
       ['authorize-coordinator-admin', `  const coordinator = siacGmailForReport_(entry, principal, 'coordination');`,
         `  const hasCap = cap => (typeof siac44HasCap_ === 'function' ? siac44HasCap_(principal, cap) : siacGmailGrant_(principal, 'admin'));
  const isActionAssign = action === 'workflowAssign' || action === 'assignSection';
  const coordinator = siacGmailForReport_(entry, principal, 'coordination') ||
    (isActionAssign ? hasCap('assign') : hasCap('reports'));`],
       ['owner-administrative-transitions', `function siacGmailTransitionRole_(entry, p, edition, transition) {
  switch (transition) {
    case 'submit': case 'correct':
      return siacGmailForReport_(entry, p, 'coordination') &&
        (transition === 'submit' || Boolean(edition.snapshot)) ? 'coordinator' : null;
    case 'consolidate':
      return siacGmailForReport_(entry, p, 'coordination') && siacGmailMayDecide_(entry, edition, p) ? 'coordinator' : null;`,
         `function siacGmailTransitionRole_(entry, p, edition, transition) {
  const canReports = typeof siac44HasCap_ === 'function' ? siac44HasCap_(p, 'reports') : siacGmailGrant_(p, 'owner_admin');
  const canCoordinate = siacGmailGrant_(p, 'owner_admin') || siacGmailForReport_(entry, p, 'coordination') || canReports;
  switch (transition) {
    case 'submit': case 'correct':
      return canCoordinate &&
        (transition === 'submit' || Boolean(edition.snapshot)) ? 'coordinator' : null;
    case 'consolidate':
      return canCoordinate && siacGmailMayDecide_(entry, edition, p) ? 'coordinator' : null;`],
    ]],

    ['Siac42Hierarchy.gs', [
      ['hierarchy-grants-ref', `function siac42HierarchyGrants_(report, principal, role) {
  if (!report || principal?.active !== true || !Array.isArray(principal.grants)) return [];
  return principal.grants.filter(grant => grant?.role === role && grant.programId === report.programId &&
    (grant.reportId === undefined || grant.reportId === report.id));
}`,
        `function siac42HierarchyGrants_(report, principal, role, reportRef) {
  if (!report || principal?.active !== true || !Array.isArray(principal.grants)) return [];
  const matchesRole = grant => grant?.role === role || (role === 'author' && grant?.role === 'autor');
  if (reportRef !== undefined) {
    if (reportRef?.entry?.report !== report) return [];
    return principal.grants.filter(grant => matchesRole(grant) &&
      ((grant.role === 'autor' && grant.programId === undefined) || siac43ReportGrantMatches_(reportRef, grant)));
  }
  return principal.grants.filter(grant => matchesRole(grant) &&
    ((grant.role === 'autor' && grant.programId === undefined) ||
      (grant.programId === report.programId && (grant.reportId === undefined || grant.reportId === report.id))));
}`],
      ['hierarchy-granted-path-autor', `function siac42HierarchyGrantedPath_(report, grants, path) {
  return Boolean(path && grants.some(grant => grant.reportId === report.id && path.has(grant.sectionId)));
}`, `function siac42HierarchyGrantedPath_(report, grants, path) {
  return Boolean(path && grants.some(grant =>
    (grant.role === 'autor' && (grant.programId === undefined || (grant.programId === report.programId && (grant.reportId === undefined || grant.reportId === report.id))))
      ? (grant.sectionId === undefined || path.has(grant.sectionId))
      : (grant.reportId === report.id && path.has(grant.sectionId))));
}`],
      ['hierarchy-author-owner', `function siac42HierarchyAuthor_(entry, principal, sectionId) {
  const report = siac42HierarchyReport_(entry);
  const grants = siac42HierarchyGrants_(report, principal, 'author');
  const path = siac42HierarchyPath_(report, entry?.sections, sectionId);
  return siac42HierarchyGrantedPath_(report, grants, path) &&
    siac42HierarchyAssignedPath_(path, principal.journalActorKey);
}`, `function siac42HierarchyAuthor_(entry, principal, sectionId) {
  const report = siac42HierarchyReport_(entry);
  const path = siac42HierarchyPath_(report, entry?.sections, sectionId);
  if (!path || !siac42HierarchyAssignedPath_(path, principal?.journalActorKey)) return false;
  if (typeof siacGmailGrant_ === 'function' && siacGmailGrant_(principal, 'owner_admin')) return true;
  const grants = siac42HierarchyGrants_(report, principal, 'author');
  return siac42HierarchyGrantedPath_(report, grants, path);
}`],
      ['hierarchy-full-role-ref-port', `function siac42HierarchyFullRole_(entry, report, principal, edition, frozen, fullRole) {`,
        `function siac42HierarchyFullRole_(entry, report, principal, edition, frozen, fullRole, reportRef) {`],
      ['hierarchy-full-role-admin', `    case 'reader':
      if (!frozen || !['Aprobado', 'Consolidado'].includes(edition.state)) return null;
      break;
    default: return null;
  }
  return siac42HierarchyGrants_(report, principal, fullRole).some(grant =>`,
        `    case 'reader':
      if (siac42HierarchyGrants_(report, principal, 'consultor', reportRef).some(g => g.sectionId === undefined)) return 'reader';
      if (!frozen || !['Aprobado', 'Consolidado'].includes(edition.state)) return null;
      break;
    default: return null;
  }
  if (fullRole === 'coordination' && typeof siacGmailGrant_ === 'function' && siacGmailGrant_(principal, 'admin')) {
    return 'coordination';
  }
  return siac42HierarchyGrants_(report, principal, fullRole, reportRef).some(grant =>`],
      ['hierarchy-read-ref-port', `  frozen = false, fullRole = null, requestedSectionId, programId, reportId,
} = {}) {
  const report = siac42HierarchyReport_(entry, programId, reportId);`,
        `  frozen = false, fullRole = null, requestedSectionId, programId, reportId, reportRef,
} = {}) {
  if (reportRef !== undefined && (reportRef?.entry !== entry ||
      (programId !== undefined && programId !== reportRef.sealedId && programId !== reportRef.publicId))) return null;
  const report = siac42HierarchyReport_(entry, reportRef === undefined ? programId : undefined, reportId);`],
      ['hierarchy-read-ref-entitlements', `  const authorizedRole = siac42HierarchyFullRole_(entry, report, principal, edition, frozen, fullRole);
  const liveAuthor = !frozen && ['Borrador', 'Devuelto'].includes(edition?.state);
  const authorGrants = frozen || liveAuthor ? siac42HierarchyGrants_(report, principal, 'author') : [];
  const readerGrants = frozen && ['Aprobado', 'Consolidado'].includes(edition.state) ?
    siac42HierarchyGrants_(report, principal, 'reader').filter(grant => grant.reportId === report.id) : [];`,
        `  const authorizedRole = siac42HierarchyFullRole_(entry, report, principal, edition, frozen, fullRole, reportRef);
  const liveAuthor = !frozen && ['Borrador', 'Devuelto'].includes(edition?.state);
  const authorGrants = frozen || liveAuthor ? siac42HierarchyGrants_(report, principal, 'author', reportRef) : [];
  const consultorGrants = siac42HierarchyGrants_(report, principal, 'consultor', reportRef).filter(g => g.sectionId !== undefined);
  const readerGrants = [
    ...consultorGrants,
    ...(frozen && ['Aprobado', 'Consolidado'].includes(edition.state) ?
      siac42HierarchyGrants_(report, principal, 'reader', reportRef).filter(grant => grant.reportId === report.id) : []),
  ];`],
    ]],

    ['GmailProjection.gs', [
      ['registry-profile-equivalents', 'grants: p.grants.map(grant => siac42PlanningGrantDto_(grant, text)),',
        'grants: p.grants.map(grant => siac44GrantDto_(grant, text)),'],
      ['workflow-reviewer-availability', `  let reviewerCandidates = [];
  if (!workflow && coord && config.workflowPolicy?.separateDuties === true) {
    reviewerCandidates = siacGmailEligibleReviewers_(entry, registry).filter(p => people.some(candidate =>
      candidate.id !== p.id && siacGmailForReport_(entry, candidate, 'approver'))).map(siacGmailPersonDto_);
  }`, `  const canConfigureReviewer = !workflow && coord && config.workflowPolicy?.separateDuties === true &&
    (siacGmailForReport_(entry, principal, 'coordination') || siac44HasCap_(principal, 'reports'));
  let reviewerCandidates = [];
  if (canConfigureReviewer) {
    const authors = siacGmailAttachAuthors_(entry);
    const roster = siacGmailRoster_(entry, registry, null, { isSubmit: true, authors });
    reviewerCandidates = siacGmailEligibleReviewers_(entry, registry, undefined, authors)
      .filter(p => siacWorkflowHasApprover_(roster, p.journalActorKey, authors)).map(siacGmailPersonDto_);
  }`],
      ['workflow-reviewer-availability-dto', '...capabilities, canActivate: reviewerCandidates.length > 0, reviewerCandidates, editions,',
        '...capabilities, canConfigureReviewer, canActivate: reviewerCandidates.length > 0, reviewerCandidates, editions,'],
      ['list-aliases-and-archived', `function siacGmailList_(state, principal, config) {
  const text = siacGmailText_(config);
  const admin = siacGmailGrant_(principal, 'admin');
  const reports = [];
  for (const entry of state.reports.values()) {
    let view;
    try { view = siacGmailReportView_(entry, principal); }
    catch (error) { if (error instanceof SiacError_ && error.code === 'NOT_FOUND') continue; throw error; }
    reports.push({ ...siacGmailReportDto_(entry, text), scope: siacGmailViewRef_(view) });
  }
  const visible = new Set(reports.map(report => report.programId));
  const programs = [];
  for (const program of state.programs.values()) {
    const canCreateReport = siacGmailGrant_(principal, 'coordination', program.id);
    if (admin || canCreateReport || visible.has(program.id)) {
      programs.push({ ...siacGmailProgramDto_(program, text), canCreateReport });
    }
  }`,
        `function siacGmailList_(state, rawPrincipal, config, reportOrigins) {
  // Sólo el consumidor servidor puede aportar los orígenes verificados; no activar en RPC aún.
  const exact = reportOrigins !== undefined;
  const principal = !exact && typeof siac43PrincipalWithAliases_ === 'function'
    ? siac43PrincipalWithAliases_(state, rawPrincipal)
    : rawPrincipal;
  const text = siacGmailText_(config);
  const admin = siacGmailGrant_(principal, 'admin');
  const reports = [];
  for (const [id, entry] of state.reports) {
    if (entry.report.archived === true) continue;
    const reportRef = exact ? siac43ReportRef_(state, reportOrigins, id) : undefined;
    if (exact && (!reportRef || !siac43ActiveProgramExact_(state, reportRef.publicId))) continue;
    let view;
    try { view = siacGmailReportView_(entry, principal, {}, reportRef); }
    catch (error) { if (error instanceof SiacError_ && error.code === 'NOT_FOUND') continue; throw error; }
    reports.push({ ...siacGmailReportDto_(entry, text), ...(exact ? { programId: reportRef.publicId } : {}),
      scope: siacGmailViewRef_(view) });
  }
  const visible = new Set(reports.map(report => report.programId));
  const programs = [];
  for (const program of state.programs.values()) {
    if (program.archived === true) continue;
    const canCreateReport = exact ? siac43CanCreateReportForProgram_(state, principal, program.id) :
      admin || siacGmailGrant_(principal, 'coordination', program.id);
    if (admin || canCreateReport || visible.has(program.id)) {
      programs.push({ ...siacGmailProgramDto_(program, text), canCreateReport });
    }
  }`],
      ['effective-catalog-list', `    macrostructures: programs.some(program => program.canCreateReport) ? siacCatalog_().map(template =>
      ({ id: template.id, title: text(template.title), year: template.year, sectionCount: template.nodes.length })) : [],`,
        `    macrostructures: (admin || programs.some(program => program.canCreateReport))
      ? (typeof siac43EffectiveCatalog_ === 'function' ? siac43EffectiveCatalog_(state) : siacCatalog_()).map(template =>
        ({ id: template.id, title: text(template.title), year: template.year, sectionCount: template.nodes.length }))
      : [],`],
      ['exclude-locked-sections-from-scopes', `  const writable = editable ? [...scope.sectionIds].filter(id => siacGmailAuthor_(entry, p, entry.sections.get(id))) : [];
  const evidenceWritable = canAssign ? [...scope.sectionIds] : writable;`,
        `  const today = editable ? siac43BogotaDate_() : null;
  const isSectionLocked = id => {
    const st = wf?.sectionStatuses?.get(id)?.status;
    return st === 'en_revision' || st === 'aprobado' ||
      (today && siac43EffectiveSectionDeadline_(entry, id, today)?.overdue);
  };
  const writable = editable ? [...scope.sectionIds].filter(id => !isSectionLocked(id) && siacGmailAuthor_(entry, p, entry.sections.get(id))) : [];
  const evidenceWritable = canAssign ? [...scope.sectionIds].filter(id => !isSectionLocked(id)) : writable;`],
      ['author-index-context', '  const placements = [...source.sections.values()].filter(section => sectionIds.has(section.id));',
        `  const indexIds = new Set(sectionIds);
  if (scope.requestedSectionId === undefined && !scope.fullRole &&
      siac42HierarchyGrants_(entry.report, principal, 'author').length) {
    for (const id of sectionIds) {
      for (const ancestorId of siac42HierarchyPath_(entry.report, source.sections, id)?.keys() ?? []) {
        indexIds.add(ancestorId);
      }
    }
  }
  const placements = [...source.sections.values()].filter(section => indexIds.has(section.id));`],
      ['effective-deadline-dto', '  const sections = placements.map(section => {',
        `  const deadlineToday = siac43BogotaDate_();
  const people = new Map([...registry.principals.values()].map(person => [person.journalActorKey, person]));
  const sections = placements.map(section => {
    if (!sectionIds.has(section.id)) {
      return { id: section.id, title: text(section.title), heading: sectionHeading(section),
        parentId: section.parentId, contextOnly: true };
    }
    const assignment = scope.frozen ? null : siac43AssignmentSource_(entry, section.id);
    const deadline = assignment ? siac43EffectiveSectionDeadline_(entry, section.id, deadlineToday, assignment) : null;
    const responsibility = assignment ? {
      inherited: assignment.id !== section.id,
      names: siacWorkflowAssignees_(assignment).map(key => {
        const person = people.get(key);
        return person ? text(person.fullName || person.name || person.email) : '';
      }).filter(Boolean),
    } : null;`],
      ['author-index-parent', 'parentId: sectionIds.has(parentId) ? parentId : null,',
        'parentId: indexIds.has(parentId) ? parentId : null,'],
      ['live-section-review-status', '      content: text(content), dueDate, ...(guidance === undefined ? {} : { guidance: text(guidance) }),',
        `      content: text(content), dueDate, ...(guidance === undefined ? {} : { guidance: text(guidance) }),
      ...(!scope.frozen ? {
        reviewStatus: siac43EffectiveStatus_(entry, section),
        reviewObservation: (siac42HierarchyAuthor_(entry, principal, id) ||
          siac44HasCap_(principal, 'review') || ['coordination', 'reviewer', 'approver'].includes(scope.fullRole))
          && entry.workflow?.sectionStatuses?.get(id)?.observation
          ? text(entry.workflow.sectionStatuses.get(id).observation) : null,
      } : {}),`],
      ['assigned-to-me-dto',
        '      canEdit: mayEdit, canDirectEdit: Boolean(mayEdit && siacGmailForReport_(entry, principal, \'author\', id) && siacWorkflowAssignees_(entry.sections.get(id)).includes(principal.journalActorKey)), canEditMaterials, ...(mayEdit || capabilities.canAssign ? { revision } : {}),',
        '      canEdit: mayEdit, canDirectEdit: Boolean(mayEdit && siacGmailForReport_(entry, principal, \'author\', id) && siacWorkflowAssignees_(entry.sections.get(id)).includes(principal.journalActorKey)), assignedToMe: Boolean(siac42HierarchyAuthor_(entry, principal, id)), ...(deadline ? { deadline } : {}), ...(responsibility ? { responsibility } : {}), canEditMaterials, ...(mayEdit || capabilities.canAssign ? { revision } : {}),'],
    ]],

    ['Workflow.gs', [
      ['lock-section-in-review-approved', `    if (!scope.sectionIds.has(input.sectionId)) siacNotFound_();
    if (!(hierarchy ? siac42HierarchyAssigned_(entry, actor.email, input.sectionId) :
        siacWorkflowAssignees_(entry.sections.get(input.sectionId)).includes(actor.email))) {
      siacFail_('FORBIDDEN', 'Solo una persona responsable puede guardar la sección.');
    }`, `    if (!scope.sectionIds.has(input.sectionId)) siacNotFound_();
    if (!(hierarchy ? siac42HierarchyAssigned_(entry, actor.email, input.sectionId) :
        siacWorkflowAssignees_(entry.sections.get(input.sectionId)).includes(actor.email))) {
      siacFail_('FORBIDDEN', 'Solo una persona responsable puede guardar la sección.');
    }
    if (typeof siac43RequireSectionWritable_ === 'function') {
      siac43RequireSectionWritable_(entry, input.sectionId);
    } else {
      const secStatus = entry.workflow?.sectionStatuses?.get(input.sectionId)?.status;
      if (secStatus === 'en_revision' || secStatus === 'aprobado') {
        siacFail_('CONFLICT', 'La sección está en revisión o aprobada y no admite edición hasta ser devuelta.');
      }
    }`],
      ['lock-evidence-in-review-approved', `  if (!mayWrite(input.sectionIds)) siacNotFound_();
  if (input.evidenceId !== undefined) {`,
        `  if (!mayWrite(input.sectionIds)) siacNotFound_();
  if (typeof siac43RequireSectionWritable_ === 'function') {
    for (const sid of input.sectionIds) siac43RequireSectionWritable_(entry, sid);
  }` + '\n  if (input.evidenceId !== undefined) {'],
    ]],

    ['Siac42WordGateway.gs', [
      ['lock-word-preview', `    const principal = siacGmailSession_(runtime, token, store, registry);
    const state = siacReplay_(events);
    const entry = state.reports.get(payload.reportId);
    if (!entry || entry.report.programId !== payload.programId || !entry.workflow) siacNotFound_();
    const edition = siacWorkflowEdition_(entry.workflow, payload.editionId);
    if (!siac42WordCanWrite_(entry, principal, payload.sectionId)) siacNotFound_();
    const current = siacWorkflowCurrent_(entry.workflow);
    if (edition !== current || !siacWorkflowEditable_(edition)) {
      siacFail_('INVALID_STATE', 'La edición no admite cambios.');
    }`, `    const principal = siacGmailSession_(runtime, token, store, registry);
    const state = siacReplay_(events);
    const entry = state.reports.get(payload.reportId);
    if (!entry || entry.report.archived === true || entry.report.programId !== payload.programId || !entry.workflow) siacNotFound_();
    const edition = siacWorkflowEdition_(entry.workflow, payload.editionId);
    if (!siac42WordCanWrite_(entry, principal, payload.sectionId)) siacNotFound_();
    const current = siacWorkflowCurrent_(entry.workflow);
    if (edition !== current || !siacWorkflowEditable_(edition)) {
      siacFail_('INVALID_STATE', 'La edición no admite cambios.');
    }
    if (typeof siac43RequireSectionWritable_ === 'function') siac43RequireSectionWritable_(entry, payload.sectionId);
    siac43RequireOpenDeadline_(entry, payload.sectionId);`],
      ['lock-word-confirm', `    const principal = checkSession();
    const state = siacReplay_(events);
    const entry = state.reports.get(payload.reportId);
    if (!entry || entry.report.programId !== payload.programId || !entry.workflow) siacNotFound_();
    const edition = siacWorkflowEdition_(entry.workflow, payload.editionId);
    if (!siac42WordCanWrite_(entry, principal, payload.sectionId)) siacNotFound_();
    const current = siacWorkflowCurrent_(entry.workflow);
    if (edition !== current || !siacWorkflowEditable_(edition)) {
      siacFail_('INVALID_STATE', 'La edición no admite cambios.');
    }`, `    const principal = checkSession();
    const state = siacReplay_(events);
    const entry = state.reports.get(payload.reportId);
    if (!entry || entry.report.archived === true || entry.report.programId !== payload.programId || !entry.workflow) siacNotFound_();
    const edition = siacWorkflowEdition_(entry.workflow, payload.editionId);
    if (!siac42WordCanWrite_(entry, principal, payload.sectionId)) siacNotFound_();
    const current = siacWorkflowCurrent_(entry.workflow);
    if (edition !== current || !siacWorkflowEditable_(edition)) {
      siacFail_('INVALID_STATE', 'La edición no admite cambios.');
    }
    if (typeof siac43RequireSectionWritable_ === 'function') siac43RequireSectionWritable_(entry, payload.sectionId);
    siac43RequireOpenDeadline_(entry, payload.sectionId);`],
      ['lock-word-project', `  const edition = siacWorkflowCheckCurrent_(workflow, command);
  siacWorkflowRequireEditable_(edition);
  const key = siacWorkflowOperationKey_(actor, command);`, `  const edition = siacWorkflowCheckCurrent_(workflow, command);
  siacWorkflowRequireEditable_(edition);
  if (typeof siac43RequireSectionWritable_ === 'function') siac43RequireSectionWritable_(entry, command.input.sectionId);
  const key = siacWorkflowOperationKey_(actor, command);`],
    ]],

    ['Siac42ChartGateway.gs', [
      ['chart-report-active', `    const entry = state.reports.get(payload.reportId);
    if (!entry || entry.report.programId !== payload.programId || !entry.workflow) siacNotFound_();`,
        `    const entry = state.reports.get(payload.reportId);
    if (!entry || entry.report.archived === true || entry.report.programId !== payload.programId || !entry.workflow) siacNotFound_();`],
      ['lock-chart-gateway', `    const current = siacWorkflowCurrent_(entry.workflow);
    if (edition !== current || !siacWorkflowEditable_(edition)) {
      siacFail_('INVALID_STATE', 'La edición no admite cambios.');
    }

    const actor = { email: principal.journalActorKey, role: 'contributor' };`, `    const current = siacWorkflowCurrent_(entry.workflow);
    if (edition !== current || !siacWorkflowEditable_(edition)) {
      siacFail_('INVALID_STATE', 'La edición no admite cambios.');
    }
    if (typeof siac43RequireSectionWritable_ === 'function') {
      siac43RequireSectionWritable_(entry, payload.sectionId);
      siac43RequireSectionWritable_(entry, payload.anchorId);
    }
    const deadlineToday = siac43BogotaDate_();
    siac43RequireOpenDeadline_(entry, payload.sectionId, deadlineToday);
    siac43RequireOpenDeadline_(entry, payload.anchorId, deadlineToday);

    const actor = { email: principal.journalActorKey, role: 'contributor' };`],
      ['lock-chart-project', `  const { sectionId, anchorId, revision } = command.input;
  const section = entry.sections.get(sectionId), anchor = entry.sections.get(anchorId);
  if (!section || !anchor || revision !== section.revision ||
      !siacWorkflowAssignees_(section).includes(actor.email) ||
      !siacWorkflowAssignees_(anchor).includes(actor.email)) {
    throw new Error('Evento inválido.');
  }`, `  const { sectionId, anchorId, revision } = command.input;
  const section = entry.sections.get(sectionId), anchor = entry.sections.get(anchorId);
  if (!section || !anchor || revision !== section.revision ||
      !siacWorkflowAssignees_(section).includes(actor.email) ||
      !siacWorkflowAssignees_(anchor).includes(actor.email)) {
    throw new Error('Evento inválido.');
  }
  if (typeof siac43RequireSectionWritable_ === 'function') {
    siac43RequireSectionWritable_(entry, sectionId);
    siac43RequireSectionWritable_(entry, anchorId);
  }`],
    ]],

    ['GmailWorkflow.gs', [
      ['session-local-check', `function siacGmailSession_(runtime, token, store, registry) {
  const session = runtime.auth.session(token, store);
  const p = registry.principals.get(session?.id);
  if (p?.active !== true || p.epoch !== session.epoch || p.journalActorKey !== session.journalActorKey ||
      siacEmail_(p.journalActorKey) !== p.journalActorKey) {
    siacFail_('UNAUTHENTICATED', 'No hay una sesión autorizada para este piloto.');
  }
  return p;
}`, `function siacGmailSession_(runtime, token, store, registry) {
  const session = runtime.auth.session(token, store);
  const p = registry.principals.get(session?.id);
  if (p?.active !== true || p.epoch !== session.epoch || p.journalActorKey !== session.journalActorKey ||
      siacEmail_(p.journalActorKey) !== p.journalActorKey) {
    siacFail_('UNAUTHENTICATED', 'No hay una sesión autorizada para este piloto.');
  }
  if (session?._localSession) {
    if (session._localSession.mustChangePassword === true) {
      siacFail_('PASSWORD_CHANGE_REQUIRED', 'Debe actualizar su contraseña antes de operar.');
    }
    if (!runtime.localAuth || runtime.localAuth.credVersionFor(p.id) !== session._localSession.credVersion) {
      siacFail_('UNAUTHENTICATED', 'La sesión local fue revocada.');
    }
  }
  return p;
}`],
      ['in-journal-aliases', `function siacGmailInJournal_(runtime, token, action, payload, work) {
  return runtime.journalTransaction((events, append, store) => {
    const registry = runtime.registry.state(store);
    const principal = siacGmailSession_(runtime, token, store, registry);
    const state = siacReplay_(events);
    const access = siacGmailAuthorize_(state, registry, principal, action, payload);
    const checkSession = () => siacGmailSession_(runtime, token, store, registry);
    const result = work({ access, state, principal, registry, events, checkSession,
      append(event) { checkSession(); append(event); } });
    checkSession(); // Allows expiry to win even during replay/projection.
    return result;
  });
}`, `function siacGmailInJournal_(runtime, token, action, payload, work) {
  return runtime.journalTransaction((events, append, store) => {
    const rawRegistry = runtime.registry.state(store);
    const rawPrincipal = siacGmailSession_(runtime, token, store, rawRegistry);
    const state = siacReplay_(events);
    const principal = typeof siac43PrincipalWithAliases_ === 'function'
      ? siac43PrincipalWithAliases_(state, rawPrincipal)
      : rawPrincipal;
    const registry = typeof siac43RegistryWithAliases_ === 'function'
      ? siac43RegistryWithAliases_(state, rawRegistry)
      : rawRegistry;
    const access = siacGmailAuthorize_(state, registry, principal, action, payload);
    const checkSession = () => siacGmailSession_(runtime, token, store, rawRegistry);
    const result = work({ access, state, principal, registry, events, checkSession,
      append(event) { checkSession(); append(event); } });
    checkSession(); // Allows expiry to win even during replay/projection.
    return result;
  });
}`],
      ['effective-catalog-domain', `    get catalog() { return siacCatalog_(); },`,
        `    get catalog() { return typeof siac43EffectiveCatalog_ === 'function' ? siac43EffectiveCatalog_(request.state) : siacCatalog_(); },`],
      ['siac43-rpc-dispatch', `  if (typeof action === 'string' && /^siac42[A-Z]/.test(action)) return siac42Gateway_(runtime, action, payload, token);`,
        `  if (typeof action === 'string' && /^siac43[A-Z]/.test(action)) return siac43Rpc_(runtime, action, payload, token);
  if (typeof action === 'string' && /^siac42[A-Z]/.test(action)) {
    const out42 = siac42Gateway_(runtime, action, payload, token);
    if (typeof siac43PostCommitMail42_ === 'function') siac43PostCommitMail42_(runtime, action, payload, out42);
    return out42;
  }`],
      ['siac43-mutation-mail-dispatch', `  const result = siacGmailInJournal_(runtime, token, action, payload, request => invoke(request));
  // A change made after the journal provider call can revoke an otherwise
  // valid acknowledgement. Read again, never append a second event.
  return siacGmailInJournal_(runtime, token, action, payload, request => {
    if (SIAC_GMAIL_WORKFLOW_MUTATIONS_.has(action)) {
      const receipt = invoke(request, { readOnly: true });
      if (!siacWorkflowEqual_(result, receipt)) siacNotFound_();
      return siacWorkspaceProjectKeys_(receipt, [...SIAC_WORKSPACE_RECEIPT_KEYS_, 'sectionId', 'sectionRevision']);
    }`, `  const result = siacGmailInJournal_(runtime, token, action, payload, request => invoke(request));
  // A change made after the journal provider call can revoke an otherwise
  // valid acknowledgement. Read again, never append a second event.
  let postMailNotices = [];
  const committed = siacGmailInJournal_(runtime, token, action, payload, request => {
    if (SIAC_GMAIL_WORKFLOW_MUTATIONS_.has(action)) {
      const receipt = invoke(request, { readOnly: true });
      if (!siacWorkflowEqual_(result, receipt)) siacNotFound_();
      if (runtime.mail?.enabled?.() && typeof siac43CollectMutationMail_ === 'function') {
        postMailNotices = siac43CollectMutationMail_(request.state, request.registry, action, payload, receipt, request.principal, runtime.config);
      }
      const dto = siacWorkspaceProjectKeys_(receipt, [...SIAC_WORKSPACE_RECEIPT_KEYS_, 'sectionId', 'sectionRevision']);
      if (action === 'saveContent') {
        const savedSection = siac43SavedSection_(request.access.entry, receipt, runtime.config);
        if (savedSection) dto.savedSection = savedSection;
      }
      return dto;
    }`],
      ['siac43-mutation-mail-return', `    return siacWorkspaceProjectKeys_(result, ['added', 'existing']);
  });
}`, `    return siacWorkspaceProjectKeys_(result, ['added', 'existing']);
  });
  if (postMailNotices.length && typeof siac43DispatchMailNotices_ === 'function') {
    siac43DispatchMailNotices_(runtime, postMailNotices);
  }
  return committed;
}`],
    ]],

    ['Siac42Bridge.gs', [
      ['siac43-event-dispatch', `  if (event.action === 'siac42ChartInsert' && typeof siac42ProjectChartEvent_ === 'function') {
    return siac42ProjectChartEvent_(state, event);
  }`, `  if (event.action === 'siac42ChartInsert' && typeof siac42ProjectChartEvent_ === 'function') {
    return siac42ProjectChartEvent_(state, event);
  }
  if (typeof event.action === 'string' && /^siac43[A-Z]/.test(event.action) && typeof siac43ProjectEvent_ === 'function') {
    return siac43ProjectEvent_(state, event);
  }`],
      ['deadline-exclude-archived', `function siac42DeadlineEntry_(state, scope) {
  const entry = state.reports.get(scope.reportId);
  if (!entry?.workflow || entry.report.programId !== scope.programId || entry.workflow.editionId !== scope.editionId ||
      !entry.sections.has(scope.sectionId)) siacNotFound_();
  return entry;
}`, `function siac42DeadlineEntry_(state, scope) {
  const entry = state.reports.get(scope.reportId);
  if (!entry?.workflow || entry.report.archived === true || entry.report.programId !== scope.programId ||
      entry.workflow.editionId !== scope.editionId || !entry.sections.has(scope.sectionId)) siacNotFound_();
  return entry;
}`],
      ['deadline-inbox-exclude-archived', `    for (const entry of state.reports.values()) {
      const wf = entry.workflow;
      if (!wf?.deadlineEvents || !siacWorkflowEditable_(siacWorkflowCurrent_(wf))) continue;`, `    for (const entry of state.reports.values()) {
      if (entry.report.archived === true) continue;
      const wf = entry.workflow;
      if (!wf?.deadlineEvents || !siacWorkflowEditable_(siacWorkflowCurrent_(wf))) continue;`],
      ['deadline-inbox-decision-version',
        '          items.push({ ...siac42DeadlinesScope_(item), requestId: item.requestId, newDueDate: item.newDueDate,',
        `          items.push({ ...siac42DeadlinesScope_(item), requestId: item.requestId, newDueDate: item.newDueDate,
            ...(canDecide ? { expectedRevision: view.revision, expectedAssignmentId: item.assignmentId,
              expectedDueDate: item.originalDueDate } : {}),`],
      ['deadline-inbox-decision-permission',
        `    const requireAdmin = () => {
      const p = siacGmailSession_(runtime, token, store, registry);
      if (!siacGmailGrant_(p, 'admin')) siacNotFound_();
    };
    requireAdmin();`,
        `    const requireAdmin = () => {
      const p = siacGmailSession_(runtime, token, store, registry);
      if (!siacGmailGrant_(p, 'admin')) siacNotFound_();
      return p;
    };
    const principal = requireAdmin();
    const canDecide = siac44HasCap_(principal, 'review') || siac44HasCap_(principal, 'reports');`],
      ['deadline-gateway-aliases', `    const checkSession = () => siacGmailSession_(runtime, token, store, registry);
    const p = checkSession(), state = siacReplay_(events);`, `    const checkSession = () => siacGmailSession_(runtime, token, store, registry);
    const rawP = checkSession(), state = siacReplay_(events);
    const p = typeof siac43PrincipalWithAliases_ === 'function' ? siac43PrincipalWithAliases_(state, rawP) : rawP;`],
      ['deadline-gateway-caps', `    const admin = siacGmailGrant_(p, 'admin');
    const coord = siacGmailForReport_(entry, p, 'coordination');
    const section = entry.sections.get(payload.sectionId);
    const author = siacGmailAuthor_(entry, p, section) && siacWorkflowAssignees_(section).includes(p.journalActorKey);
    const permitted = { request: author, decide: admin, regularize: admin || coord };`, `    const hasCap = cap => (typeof siac44HasCap_ === 'function' ? siac44HasCap_(p, cap) : siacGmailGrant_(p, 'admin'));
    const admin = siacGmailGrant_(p, 'admin');
    const canDecide = hasCap('review') || hasCap('reports');
    const canReg = hasCap('assign') || hasCap('reports');
    const coord = siacGmailForReport_(entry, p, 'coordination');
    const section = entry.sections.get(payload.sectionId);
    const author = siacGmailAuthor_(entry, p, section) && siacWorkflowAssignees_(section).includes(p.journalActorKey);
    const permitted = { request: author, decide: canDecide, regularize: canReg || coord };`],
    ]],

    ['Siac42Planning.gs', [
      ['planning-profile-equivalents-excel-history', 'change.grants.map(grant => siac42PlanningGrantDto_(grant, text))',
        'change.grants.map(grant => siac44GrantDto_(grant, text))'],
      ['planning-profile-equivalents-history', 'input.grants.map(grant => siac42PlanningGrantDto_(grant, text))',
        'input.grants.map(grant => siac44GrantDto_(grant, text))'],
      ['planning-global-profile-scope', "    const validateGrant = grant => grant.role === 'admin' || siac42PlanningGrantExists_(journal(), grant);",
        '    const validateGrant = grant => grant.programId === undefined || siac42PlanningGrantExists_(journal(), grant);'],
      ['planning-profile-equivalents-update', '      const grants = siacGmailRegistryGrants_(payload.grants);',
        `      const target = view.principals.get(payload.principalId);
      const current = (target?.status === 'pending' ? target.intendedGrants : target?.grants) ?? [];
      const grants = siacGmailRegistryGrants_(Array.isArray(payload.grants)
        ? payload.grants.map(grant => siac44RegistryGrant_(grant, current)) : payload.grants);`],
      ['planning-sealed-report-origins', `  const { events } = siacWorkspaceLoadJournal_(siacWorkspaceJournalConfig_(runtime.config), false);
  return siacReplay_(events);`,
        `  const { events } = siacWorkspaceLoadJournal_(siacWorkspaceJournalConfig_(runtime.config), false);
  return { ...siacReplay_(events), reportOrigins43: siac43ReportOrigins_(events) };`],
      ['planning-aliases-and-archived', `function siac42PlanningGrantExists_(state, grant) {
  const { programId, reportId, sectionId } = grant;
  if (state.programs.get(programId)?.id !== programId) return false;
  if (reportId === undefined) return true;
  const entry = state.reports.get(reportId);
  const report = siac42HierarchyReport_(entry, programId, reportId);
  return Boolean(report && (sectionId === undefined || siac42HierarchyPath_(report, entry.sections, sectionId)));
}

function siac42PlanningReports_(state, text) {
  const programs = [...state.programs.values()].map(program => ({ id: program.id, name: text(program.name) }));
  const reports = [];
  for (const [reportId, entry] of state.reports) {
    const report = siac42HierarchyReport_(entry, undefined, reportId);
    if (!report || state.programs.get(report.programId)?.id !== report.programId) continue;
    const sections = [];
    for (const [sectionId, section] of entry.sections) {
      if (!siac42HierarchyPath_(report, entry.sections, sectionId)) continue;
      sections.push({ id: sectionId, parentId: section.parentId, title: text(section.title) });
    }
    reports.push({ id: reportId, programId: report.programId, title: text(report.title), sections });
  }
  return { programs, reports };
}`, `function siac42PlanningGrantExists_(state, grant) {
  const { programId, reportId, sectionId } = grant;
  if (reportId === undefined) return sectionId === undefined && siac43ActiveProgramExact_(state, programId);
  const ref = siac43ReportRef_(state, state.reportOrigins43, reportId, programId);
  return Boolean(ref && ref.entry.report.archived !== true && siac43ActiveProgramExact_(state, ref.publicId) &&
    siac43ReportGrantMatches_(ref, grant));
}

function siac42PlanningReports_(state, text, reportOrigins = state.reportOrigins43) {
  const programs = [...state.programs.values()]
    .filter(program => siac43ActiveProgramExact_(state, program.id))
    .map(program => ({ id: program.id, name: text(program.name) }));
  const reports = [];
  for (const reportId of state.reports.keys()) {
    const ref = siac43ReportRef_(state, reportOrigins, reportId);
    if (!ref || ref.entry.report.archived === true || !siac43ActiveProgramExact_(state, ref.publicId)) continue;
    const { entry, publicId } = ref;
    const report = entry.report;
    const sections = [];
    for (const [sectionId, section] of entry.sections) {
      if (!siac42HierarchyPath_(report, entry.sections, sectionId)) continue;
      sections.push({ id: sectionId, parentId: section.parentId, title: text(section.title) });
    }
    reports.push({ id: reportId, programId: publicId, title: text(report.title), sections });
  }
  return { programs, reports };
}`],
    ]],

    ['Siac42UsersExcel.gs', [
      ['excel-owner-admin-actor', `          const actor = tx.principal();
          const email = canonicalEmail(actor?.email);
          const grants = grantsValue(actor?.grants);
          if (actor?.active !== true || !internalId(actor.id) || !safeTime(actor.epoch) || !email ||
              mailbox(email) === owner || !grants?.some(grant => grant.role === 'admin')) {
            fail('USERS_ADMIN_REQUIRED', 'Sólo Planeación puede administrar el padrón.');
          }`, `          const actor = tx.principal();
          const email = canonicalEmail(actor?.email);
          const grants = grantsValue(actor?.grants);
          const isOwnerAdminActor = Boolean(grants?.some(grant => grant.role === 'owner_admin'));
          if (actor?.active !== true || !internalId(actor.id) || !safeTime(actor.epoch) || !email ||
              (!isOwnerAdminActor && mailbox(email) === owner) ||
              !siac44HasCap_(actor, 'users')) {
            fail('USERS_ADMIN_REQUIRED', 'Sólo Planeación puede administrar el padrón.');
          }`],
      ['excel-protect-owner-admin-row', `    if (key === mailbox(actor.email) || current?.id === actor.id) issues.push('self-change');
    else if (key === owner) issues.push('owner-mailbox');`,
        `    if (key === mailbox(actor.email) || current?.id === actor.id) issues.push('self-change');
    else if (key === owner || [...(current?.grants || []), ...(current?.intendedGrants || [])]
      .some(g => ['owner_admin', 'superadministrador', 'superadmin_delegado'].includes(g.role))) issues.push('owner-mailbox');`],
    ]],

    ['Siac42ExcelGateway.gs', [
      ['excel-invited-by-admin', `      const principal = helpers.newPrincipal(view, assigned.get(change.email), change.email);
      principal.name = change.name;
      principal.intendedGrants = change.grants.map(grant => ({ ...grant }));
      principal.version = 1;`, `      if (change.grants.some(g => ['owner_admin', 'superadministrador', 'superadmin_delegado'].includes(g.role))) siacGmailDeny_();
      const principal = helpers.newPrincipal(view, assigned.get(change.email), change.email);
      principal.name = change.name;
      principal.fullName = change.name;
      principal.invitedByAdmin = true;
      principal.intendedGrants = change.grants.map(grant => ({ ...grant }));
      principal.version = 1;`],
      ['excel-sync-fullname', `      if (!principal || principal.id === actor || principal.email !== change.email ||
          matches.length !== 1 || matches[0] !== principal ||
          !['pending', 'bound'].includes(principal.status)) siacGmailDeny_();
      principal.name = change.name;`, `      if (!principal || principal.id === actor || principal.email !== change.email ||
          matches.length !== 1 || matches[0] !== principal ||
          !['pending', 'bound'].includes(principal.status)) siacGmailDeny_();
      const curGrants = principal.status === 'pending' ? (principal.intendedGrants ?? []) : (principal.grants ?? []);
      if (principal.id === view.ownerAdminId ||
          curGrants.some(g => ['owner_admin', 'superadministrador', 'superadmin_delegado'].includes(g.role))) siacGmailDeny_();
      if (siacGmailOwn_(change, 'grants') &&
          change.grants.some(g => ['owner_admin', 'superadministrador', 'superadmin_delegado'].includes(g.role))) siacGmailDeny_();
      principal.name = change.name;
      principal.fullName = change.name;`],
      ['excel-list-users-fullname', `          listUsers: () => [...view.principals.values()].map(p => ({
            id: p.id, email: p.email, name: p.name ?? '', status: p.status,`,
        `          listUsers: () => [...view.principals.values()].map(p => ({
            id: p.id, email: p.email, name: p.fullName || p.name || '', status: p.status,`],
    ]],
  ]);
}

function transform43(files) {
  if (!Array.isArray(files)) throw new Error('SIAC 4.3: se requiere arreglo de archivos.');
  const pending = patchEntries();
  const htmlReplacements = new Map([
    ['GmailIndex.html', readSiac43Html('Siac43Index.html')],
    ['GmailClient.html', readSiac43Html('Siac43Client.html')],
  ]);
  const indexText = htmlReplacements.get('GmailIndex.html').toString('utf8');
  if (!/<\?!=\s*siacGmailIncludeClient_\(\);\s*\?>/.test(indexText)) {
    throw new Error('SIAC 4.3: Siac43Index.html debe conservar el marcador <?!= siacGmailIncludeClient_(); ?>.');
  }

  const result = files.map(file => {
    if (htmlReplacements.has(file.name)) {
      const bytes = htmlReplacements.get(file.name);
      htmlReplacements.delete(file.name);
      return { ...file, bytes };
    }
    const patches = pending.get(file.name);
    if (!patches?.length) return file;
    pending.delete(file.name);
    const raw = file.bytes.toString('utf8');
    if (!Buffer.from(raw).equals(file.bytes)) {
      throw new Error(`SIAC 4.3: UTF-8 inválido en ${file.name}.`);
    }
    const crlf = raw.includes('\r\n');
    let content = raw.replace(/\r\n/g, '\n');
    for (const [label, before, after] of patches) {
      content = replaceUnique(content, before, after, `${file.name}:${label}`);
    }
    if (content === raw.replace(/\r\n/g, '\n')) return file;
    return { ...file, bytes: Buffer.from(crlf ? content.replace(/\n/g, '\r\n') : content) };
  });
  if (pending.size) {
    throw new Error(`SIAC 4.3: archivos requeridos ausentes: ${[...pending.keys()].join(', ')}.`);
  }
  if (htmlReplacements.size) {
    throw new Error(`SIAC 4.3: archivos HTML requeridos ausentes: ${[...htmlReplacements.keys()].join(', ')}.`);
  }
  return result;
}

module.exports = { transform43 };
