// Only these five top-level functions are browser entry points.
function doGet(e) {
  try {
    const runtime = siacGmailRuntime_();
    runtime.requireConfig();
    const input = siacGmailCallbackInput_(e);
    if (!input) {
      return HtmlService.createTemplateFromFile('GmailIndex').evaluate()
        .addMetaTag('viewport', 'width=device-width, initial-scale=1');
    }
    const { handoff } = runtime.auth.callback(input);
    runtime.requireConfig();
    if (!siacGmailValue32_(handoff)) siacGmailDeny_();
    // Canonical base64url only. Never interpolate state, code, attemptId,
    // parameters, error details, or the session into callback HTML.
    return HtmlService.createHtmlOutput(
      '<!doctype html><html lang="es"><meta charset="utf-8"><title>SIAC</title>' +
      '<main><p>Copie este código en la pestaña inicial de SIAC.</p>' +
      `<code id="siac-gmail-handoff">${handoff}</code></main></html>`);
  } catch (_) {
    return HtmlService.createHtmlOutput(
      '<!doctype html><html lang="es"><meta charset="utf-8"><title>SIAC</title>' +
      '<main><p>No se pudo continuar. Vuelva a la pestaña inicial de SIAC.</p></main></html>');
  }
}

function siacGmailCallbackInput_(e) {
  if (e?.pathInfo) siacGmailDeny_();
  const all = e?.parameters ?? {};
  const first = e?.parameter;
  if (!siacObject_(all) || (first !== undefined && !siacObject_(first))) siacGmailDeny_();
  const keys = Object.keys(all);
  if (first !== undefined && (!siacGmailFields_(first, keys) || keys.some(key => first[key] !== all[key]?.[0]))) {
    siacGmailDeny_();
  }
  if (!keys.length && !e?.queryString) return null;
  // Google can include these single-valued metadata parameters. They
  // never select an identity and are not used or rendered.
  const allowed = ['code', 'state', 'scope', 'authuser', 'prompt', 'hd', 'iss'];
  if (keys.some(key => !allowed.includes(key) || !Array.isArray(all[key]) || all[key].length !== 1 ||
      typeof all[key][0] !== 'string' || all[key][0].length > 2048 || /[\x00-\x1f\x7f]/.test(all[key][0]))) siacGmailDeny_();
  const state = siacOwn_(all, 'state') && all.state[0], code = siacOwn_(all, 'code') && all.code[0];
  if (!siacGmailValue32_(state) || !siacGmailAscii_(code, 2048)) siacGmailDeny_();
  return { code, state };
}

function rpc(action, payload, token) {
  return siacEnvelope_(() => siacGmailRpc_(siacGmailRuntime_(), action, payload, token));
}

function siacGmailBrowserAuth_(work) {
  return siacEnvelope_(() => {
    try {
      const runtime = siacGmailRuntime_();
      runtime.requireConfig();
      const result = work(runtime.auth);
      runtime.requireConfig();
      return result;
    } catch (_) {
      siacFail_('UNAUTHENTICATED', 'No se pudo autorizar el ingreso al piloto.');
    }
  });
}

function authBegin(input) {
  return siacGmailBrowserAuth_(auth => {
    if (!siacGmailFields_(input, ['challenge', 'admissionCode'])) siacGmailDeny_();
    const { attemptId, authorizationUrl } = auth.begin(input);
    return { attemptId, authorizationUrl };
  });
}

function authRedeem(input) {
  return siacGmailBrowserAuth_(auth => {
    if (!siacGmailFields_(input, ['attemptId', 'proof', 'handoff'])) siacGmailDeny_();
    const { session, expiresAt } = auth.redeem(input);
    return { session, expiresAt };
  });
}

function authLogout(token) {
  return siacGmailBrowserAuth_(auth => {
    if (!siacGmailValue32_(token)) siacGmailDeny_();
    auth.logout(token);
    return { loggedOut: true };
  });
}

// Only the main template uses this, and no filename is client-selected.
function siacGmailIncludeClient_() {
  return HtmlService.createHtmlOutputFromFile('GmailClient').getContent();
}
