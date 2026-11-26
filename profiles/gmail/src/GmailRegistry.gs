// Event-sourced Gmail membership. Only the runtime supplies a verified OIDC
// observation or an admin principal obtained from its current locked session.
const SIAC_GMAIL_REGISTRY_USERS_ = 16;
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
});
const SIAC_GMAIL_REGISTRY_CAP_ = Object.values(SIAC_GMAIL_REGISTRY_LANES_).reduce((sum, lane) => sum + lane.rows, 0);
const SIAC_GMAIL_REGISTRY_ACTION_FIELDS_ = Object.freeze({
  bootstrapInvite: ['email'], bootstrapBind: ['principalId', 'sub'], bootstrapCancel: ['principalId'],
  recoverAdminAdmission: ['principalId', 'sub'],
  preregister: ['email'], issueAdmission: ['principalId'], bind: ['principalId', 'sub'],
  setGrants: ['principalId', 'grants'], suspend: ['principalId'], restore: ['principalId'], revoke: ['principalId'],
  observe: ['principalId', 'sub'],
});

function siacGmailFields_(object, fields) {
  return siacGmailRecord_(object) && Object.keys(object).length === fields.length &&
    fields.every(field => siacGmailOwn_(object, field));
}

function siacGmailMailboxKey_(email) {
  // The canonical OIDC helper rejects plus aliases and googlemail.com.
  // Dotted Gmail addresses remain exact for OIDC, but are one mailbox here.
  const canonical = siacGmailCanonicalEmail_(email);
  return canonical && canonical.replace(/\./g, '');
}

function siacGmailRegistryGrants_(grants) {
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
          /[*\x00-\x1f\x7f\u2028\u2029\uD800-\uDFFF]/u.test(value)) siacGmailDeny_();
      result[key] = value;
    }
    const signature = JSON.stringify(result);
    if (seen.has(signature)) siacGmailDeny_();
    seen.add(signature);
    return result;
  });
}

function siacGmailRegistry_(deps) {
  const issuer = 'https://accounts.google.com';
  const owner = siacGmailMailboxKey_(deps.ownerEmail);
  if (!owner) siacGmailDeny_();
  const isAdmin = p => p?.active === true && p.grants.some(grant => grant.role === 'admin');
  const live = (p, at) => p?.admission?.expiresAt > at && (p.status === 'pending' || p.active);
  const standardId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
  const requestIdOk = id => standardId(id) && !id.startsWith('oidc_');
  const now = () => {
    const at = deps.now();
    if (!siacGmailClock_(at) || at > Number.MAX_SAFE_INTEGER - SIAC_GMAIL_REGISTRY_INVITE_MS_) siacGmailDeny_();
    return at;
  };
  const readPrincipal = p => p ? {
    id: p.id, email: p.email, journalActorKey: p.journalActorKey, active: p.active, epoch: p.epoch,
    grants: p.grants.map(grant => ({ ...grant })),
  } : null;

  function inputFor(action, raw) {
    if (!siacGmailOwn_(SIAC_GMAIL_REGISTRY_ACTION_FIELDS_, action)) siacGmailDeny_();
    const base = SIAC_GMAIL_REGISTRY_ACTION_FIELDS_[action];
    const fields = action === 'recoverAdminAdmission' && siacGmailOwn_(raw ?? {}, 'replacesRequestId')
      ? [...base, 'replacesRequestId'] : base;
    if (!siacGmailFields_(raw, fields)) siacGmailDeny_();
    const input = {};
    for (const field of fields) {
      const value = raw[field];
      if (field === 'email') {
        const email = siacGmailCanonicalEmail_(value);
        if (!email || siacGmailMailboxKey_(email) === owner) siacGmailDeny_();
        input.email = email;
      } else if (field === 'grants') {
        input.grants = siacGmailRegistryGrants_(value);
      } else {
        const valid = field === 'sub' ? siacGmailAscii_(value, 255) :
          field === 'replacesRequestId' ? requestIdOk(value) : siacGmailValue32_(value);
        if (!valid) siacGmailDeny_();
        input[field] = value;
      }
    }
    return input;
  }

  function checkAuthority(view, actor, epoch, action) {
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
  }

  function laneFor(view, action, input) {
    if (action === 'revoke' || action === 'bootstrapCancel') return 'terminal';
    if (action === 'recoverAdminAdmission') return 'recovery';
    if (['suspend', 'restore', 'bootstrapBind'].includes(action) ||
        (action === 'bootstrapInvite' && !view.candidate) ||
        (action === 'observe' && !view.bootstrapped && view.candidate === input.principalId)) return 'safety';
    if (action === 'setGrants') {
      const existing = view.principals.get(input.principalId)?.grants;
      if (existing && input.grants.length < existing.length) {
        const keys = new Set(existing.map(value => JSON.stringify(value)));
        if (input.grants.every(value => keys.has(JSON.stringify(value)))) return 'safety';
      }
    }
    return 'ordinary';
  }

  function newPrincipal(view, id, email) {
    const mailbox = siacGmailMailboxKey_(email);
    if (!siacGmailValue32_(id) || view.principals.has(id) || view.mailboxes.has(mailbox) ||
        view.principals.size >= SIAC_GMAIL_REGISTRY_USERS_) siacGmailDeny_();
    const p = { id, email, journalActorKey: `${id.toLowerCase()}@actors.siac.invalid`,
      status: 'pending', active: false, epoch: 0, observation: null, identity: null, grants: [], admission: null };
    if ([...view.principals.values()].some(other => other.journalActorKey === p.journalActorKey)) siacGmailDeny_();
    view.principals.set(id, p);
    view.mailboxes.set(mailbox, id);
    return p;
  }

  function apply(view, event) {
    if (!siacGmailFields_(event, ['id', 'at', 'actor', 'epoch', 'action', 'input', 'data', 'lane']) ||
        !standardId(event.id) || view.receipts.has(event.id) || !siacGmailClock_(event.at) ||
        event.at < view.lastAt) siacGmailDeny_();
    const { id, at, actor, epoch, action, data } = event;
    const input = inputFor(action, event.input);
    checkAuthority(view, actor, epoch, action);
    const create = action === 'preregister' || action === 'bootstrapInvite';
    const recovery = action === 'recoverAdminAdmission';
    const issue = action === 'issueAdmission' || action === 'bootstrapInvite' || recovery;
    // The authenticated storage label is checked against business semantics;
    // changing it cannot move a mutation into a less-used lane.
    const lane = laneFor(view, action, input);
    if (event.lane !== lane || view.laneRows[lane] >= SIAC_GMAIL_REGISTRY_LANES_[lane].rows) siacGmailDeny_();
    const fields = [...(create ? ['principalId'] : []), ...(issue ? ['hash', 'expiresAt'] : [])];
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
    if (!p) siacGmailDeny_();
    if (issue) {
      if (recovery) {
        if (!isAdmin(p) || p.status !== 'bound' || p.identity?.issuer !== issuer ||
            p.identity?.sub !== input.sub) siacGmailDeny_();
        const { replacesRequestId } = input;
        if (replacesRequestId === undefined ? live(p, at) :
          (!live(p, at) || p.admission.source !== action || p.admission.requestId !== replacesRequestId)) siacGmailDeny_();
      }
      if (!(p.status === 'pending' || p.active) || !siacGmailValue32_(data.hash) ||
          view.admissionHashes.has(data.hash) || !Number.isSafeInteger(data.expiresAt) ||
          data.expiresAt !== at + SIAC_GMAIL_REGISTRY_INVITE_MS_) siacGmailDeny_();
      p.admission = { hash: data.hash, expiresAt: data.expiresAt, source: action, requestId: id };
      view.admissionHashes.add(data.hash);
    } else if (action === 'observe') {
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
      }
    } else if (action === 'setGrants') {
      if (!p.active) siacGmailDeny_();
      p.grants = input.grants;
      p.epoch++;
    } else if (action === 'suspend' || action === 'revoke' || action === 'bootstrapCancel') {
      if (action === 'bootstrapCancel') {
        if (view.candidate !== p.id || p.status !== 'pending') siacGmailDeny_();
        view.candidate = null;
      }
      if (action === 'suspend' ? !p.active : p.status === 'revoked') siacGmailDeny_();
      p.status = action === 'suspend' ? 'suspended' : 'revoked';
      p.active = false;
      p.admission = null;
      if (action !== 'suspend') p.grants = [];
      p.epoch++;
    } else if (action === 'restore') {
      if (p.status !== 'suspended') siacGmailDeny_();
      p.status = 'bound';
      p.active = true;
      p.epoch++;
    }
    if (view.bootstrapped && ![...view.principals.values()].some(isAdmin)) siacGmailDeny_();
    view.lastAt = at;
    view.laneRows[lane]++;
    view.receipts.set(id, { id, actor, epoch, action, input, principalId: p.id, ordinal: view.receipts.size + 1 });
    return view.receipts.get(id);
  }

  function state(store) {
    const view = { principals: new Map(), mailboxes: new Map(), subjects: new Map(),
      admissionHashes: new Set(), receipts: new Map(), candidate: null, bootstrapped: false, lastAt: 0,
      laneRows: Object.fromEntries(Object.keys(SIAC_GMAIL_REGISTRY_LANES_).map(lane => [lane, 0])) };
    for (const event of deps.read(store)) apply(view, event);
    return view; // Fresh server-only projection: never serialize as a browser DTO.
  }

  function mutate(store, authority, command) {
    const { requestId, action, ...raw } = command ?? {};
    if (!requestIdOk(requestId) || !siacGmailOwn_(SIAC_GMAIL_REGISTRY_ACTION_FIELDS_, action) ||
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
    }
    const data = {};
    let admissionCode;
    if (action === 'preregister' || action === 'bootstrapInvite') {
      data.principalId = action === 'bootstrapInvite' && view.candidate || deps.random('registry-principal');
    }
    if (['bootstrapInvite', 'issueAdmission', 'recoverAdminAdmission'].includes(action)) {
      admissionCode = deps.random('registry-admission');
      if (!siacGmailValue32_(admissionCode)) siacGmailDeny_();
      data.hash = deps.digest(admissionCode);
    }
    const at = now();
    if (admissionCode !== undefined) data.expiresAt = at + SIAC_GMAIL_REGISTRY_INVITE_MS_;
    const event = { id: requestId, at, actor, epoch, action, input, data, lane: laneFor(view, action, input) };
    const saved = apply(view, event);
    deps.append(store, saved.ordinal, event);
    const result = receipt(saved, false);
    return admissionCode === undefined ? result : { ...result, admissionCode, expiresAt: data.expiresAt };
  }

  function observe(store, identity) {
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
    const event = { id: `oidc_${random}`, at, actor: 'oidc', epoch: null, action: 'observe', input,
      data: {}, lane: laneFor(view, 'observe', input) };
    const saved = apply(view, event);
    deps.append(store, saved.ordinal, event);
    return null; // A verified observation is not an authentication grant.
  }

  function admission(store, hashCode) {
    if (!siacGmailValue32_(hashCode)) return null;
    const view = state(store);
    const at = now();
    for (const p of view.principals.values()) {
      if (live(p, at) && siacGmailEqual_(p.admission.hash, hashCode)) {
        return { id: p.id, email: p.email, expiresAt: p.admission.expiresAt };
      }
    }
    return null;
  }

  return Object.freeze({ state, mutate, observe, admission, principal: (store, id) =>
    readPrincipal(state(store).principals.get(id)) });
}
