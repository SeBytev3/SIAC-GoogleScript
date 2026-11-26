// Narrow Google OIDC verifier for Apps Script V8; never invoke on browser-supplied JWTs.
function siacGmailVerifyOidc_(token, jwks, options) {
  return siacGmailGuard_(() => {
    if (!siacGmailOidcReady_() || !siacGmailRecord_(options) || !siacGmailJwtSize_(token)) siacGmailDeny_();
    const { clientId, nonce, now } = options;
    if (!siacGmailAscii_(clientId, 256) || !siacGmailValue32_(nonce) || !siacGmailClock_(now)) siacGmailDeny_();
    const parts = token.split('.');
    if (parts.length !== 3) siacGmailDeny_();
    const [head, payload, encodedSignature] = parts;
    const header = siacGmailJson_(siacGmailJwtAscii_(head, 1024));
    if (header.alg !== 'RS256' || !siacGmailKid_(header.kid) ||
        Object.keys(header).some(key => !['alg', 'kid', 'typ'].includes(key)) ||
        (siacGmailOwn_(header, 'typ') && header.typ !== 'JWT')) siacGmailDeny_();

    const claimsText = siacGmailJwtAscii_(payload, 8192);
    const modulus = siacGmailRsaKey_(jwks, header.kid);
    const signature = siacGmailBase64url_(encodedSignature, 683);
    if (signature.length !== modulus.length) siacGmailDeny_();
    siacGmailVerifyRs256_(`${head}.${payload}`, modulus, signature);

    const claims = siacGmailJson_(claimsText);
    const { iss, aud, azp, exp, iat, sub, email, email_verified } = claims;
    const seconds = now / 1000;
    const canonicalEmail = siacGmailCanonicalEmail_(email);
    // No additional audience is trusted by this single-client profile.
    if ((iss !== 'https://accounts.google.com' && iss !== 'accounts.google.com') ||
        !(aud === clientId || (Array.isArray(aud) && aud.length === 1 && aud[0] === clientId)) ||
        (siacGmailOwn_(claims, 'azp') && azp !== clientId) ||
        !Number.isSafeInteger(exp) || !Number.isSafeInteger(iat) || iat <= 0 ||
        exp <= seconds || exp <= iat || iat > seconds + 60 || iat < seconds - 300 ||
        (siacGmailOwn_(claims, 'nbf') && (!Number.isSafeInteger(claims.nbf) || claims.nbf > seconds)) ||
        !siacGmailEqual_(claims.nonce, nonce) || !siacGmailAscii_(sub, 255) ||
        email_verified !== true || !canonicalEmail) siacGmailDeny_();
    return { issuer: 'https://accounts.google.com', sub, email: canonicalEmail };
  });
}

function siacGmailCanonicalEmail_(value) {
  return siacGmailAscii_(value, 74) && /^[a-z0-9]+(?:\.[a-z0-9]+)*@gmail\.com$/i.test(value)
    ? value.toLowerCase() : null;
}

function siacGmailOidcReady_() {
  return typeof BigInt === 'function' && typeof Utilities !== 'undefined' && Utilities !== null &&
    typeof Utilities.computeDigest === 'function' && Utilities.DigestAlgorithm != null &&
    Utilities.DigestAlgorithm.SHA_256 != null && Utilities.Charset != null && Utilities.Charset.UTF_8 != null;
}

function siacGmailJwtSize_(token) {
  return typeof token === 'string' && token.length > 0 && token.length <= 1024 + 8192 + 683 + 2;
}

function siacGmailRsaKey_(jwks, kid) {
  if (!siacGmailRecord_(jwks) || !Array.isArray(jwks.keys) || jwks.keys.length > 32) siacGmailDeny_();
  const seen = new Set();
  let selected;
  for (const key of jwks.keys) {
    if (!siacGmailRecord_(key) || !siacGmailOwn_(key, 'kid') || !siacGmailKid_(key.kid) ||
        seen.has(key.kid)) siacGmailDeny_();
    seen.add(key.kid);
    if (key.kid === kid) selected = key;
  }
  if (!selected || !['kty', 'n', 'e'].every(key => siacGmailOwn_(selected, key)) ||
      selected.kty !== 'RSA' || selected.e !== 'AQAB' ||
      (siacGmailOwn_(selected, 'alg') && selected.alg !== 'RS256') ||
      (siacGmailOwn_(selected, 'use') && selected.use !== 'sig') ||
      (siacGmailOwn_(selected, 'key_ops') &&
        (!Array.isArray(selected.key_ops) || selected.key_ops.length !== 1 || selected.key_ops[0] !== 'verify'))) siacGmailDeny_();
  const modulus = siacGmailBase64url_(selected.n, 683);
  const bits = (modulus.length - 1) * 8 + 32 - Math.clz32(modulus[0]);
  if (modulus[0] === 0 || bits < 2048 || bits > 4096 || !(modulus[modulus.length - 1] & 1)) siacGmailDeny_();
  return modulus;
}

function siacGmailVerifyRs256_(input, modulus, signature) {
  const n = BigInt(`0x${siacGmailHex_(modulus)}`);
  const s = BigInt(`0x${siacGmailHex_(signature)}`);
  if (s >= n) siacGmailDeny_();
  // Fixed e = 2^16 + 1; compare the entire EMSA-PKCS1-v1_5 block, not a digest suffix.
  let m = s;
  for (let i = 0; i < 16; i++) m = (m * m) % n;
  m = (m * s) % n;
  const sha = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, input, Utilities.Charset.UTF_8);
  if (!sha || sha.length !== 32) siacGmailDeny_();
  const digestInfo = `3031300d060960864801650304020105000420${siacGmailHex_(sha)}`;
  const expected = `0001${'ff'.repeat(modulus.length - 3 - digestInfo.length / 2)}00${digestInfo}`;
  if (!siacGmailEqual_(m.toString(16).padStart(modulus.length * 2, '0'), expected)) siacGmailDeny_();
}

function siacGmailJwtAscii_(segment, bound) {
  const bytes = siacGmailBase64url_(segment, bound);
  if (bytes.some(byte => byte > 0x7f)) siacGmailDeny_();
  return String.fromCharCode(...bytes);
}

function siacGmailBase64url_(text, bound) {
  if (typeof text !== 'string' || !text.length || text.length > bound ||
      text.length % 4 === 1 || /[^A-Za-z0-9_-]/.test(text)) siacGmailDeny_();
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const bytes = [];
  let bits = 0, value = 0;
  for (let i = 0; i < text.length; i++) {
    value = (value << 6) | alphabet.indexOf(text[i]);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push(value >> bits);
      value &= (1 << bits) - 1;
    }
  }
  if (value !== 0) siacGmailDeny_(); // Canonical encoding: unused trailing bits are zero.
  return bytes;
}

function siacGmailJson_(text) {
  const parsed = JSON.parse(text);
  if (!siacGmailRecord_(parsed)) siacGmailDeny_();
  // JSON.parse accepts duplicate members. Walk the already-valid tokens to reject
  // duplicates (including equivalent escapes) without accepting alternate parse rules.
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/g;
  const containers = [];
  let match;
  while ((match = tokens.exec(text))) {
    const part = match[0];
    if (part === '{' || part === '[') {
      if (containers.length >= 32) siacGmailDeny_();
      containers.push(part === '{' ? new Set() : null);
    } else if (part === '}' || part === ']') {
      containers.pop();
    } else {
      let next = tokens.lastIndex;
      while (text[next] === ' ' || text[next] === '\t' || text[next] === '\n' || text[next] === '\r') next++;
      if (text[next] === ':') {
        const keys = containers[containers.length - 1];
        const key = JSON.parse(part);
        if (keys.has(key)) siacGmailDeny_();
        keys.add(key);
      }
    }
  }
  return parsed;
}

function siacGmailValue32_(value) {
  // 32 unpadded bytes occupy 43 chars; the final char must have two zero low bits.
  return typeof value === 'string' && value.length === 43 &&
    /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
}

function siacGmailKid_(value) {
  return siacGmailAscii_(value, 128) && !/[^A-Za-z0-9_.-]/.test(value);
}

function siacGmailAscii_(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[^\x21-\x7e]/.test(value);
}

function siacGmailHex_(bytes) {
  return Array.from(bytes, byte => (byte & 255).toString(16).padStart(2, '0')).join('');
}

function siacGmailEqual_(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function siacGmailRecord_(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function siacGmailOwn_(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function siacGmailClock_(now) {
  return Number.isSafeInteger(now) && now >= 0 && now <= Number.MAX_SAFE_INTEGER - 1800000;
}

function siacGmailDeny_() {
  throw new Error('GMAIL_AUTH_DENIED');
}

function siacGmailGuard_(work) {
  try {
    return work();
  } catch (_) {
    // Never expose upstream, provider, configuration or storage error details.
    siacGmailDeny_();
  }
}
