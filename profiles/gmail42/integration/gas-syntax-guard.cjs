'use strict';

// Static & VM compatibility guard for Google Apps Script (V8 / ES2020 subset).
// Zero external dependencies.
const vm = require('node:vm');

const REGEX_AFTER_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'await', 'yield',
  'in', 'instanceof', 'new', 'else', 'do', 'of', 'export', 'default',
]);
const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const ABSENT_METHODS = new Set([
  'replaceAll', 'at', 'findLast', 'findLastIndex', 'toSorted', 'toReversed', 'toSpliced',
]);
const GLOBAL_OBJECTS = new Set(['globalThis', 'window', 'self']);
const ERROR_CONSTRUCTORS = new Set([
  'Error', 'AggregateError', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError',
]);
const IDENT_START_RE = /[\p{ID_Start}$_]/u;
const IDENT_PART_RE = /[\p{ID_Continue}$\u200c\u200d]/u;

function normalizeFileInput(entry) {
  if (!entry || typeof entry.name !== 'string' || !entry.name) {
    throw new Error('Entrada inválida para gas-syntax-guard: falta name.');
  }
  let text;
  if (Buffer.isBuffer(entry.bytes)) text = entry.bytes.toString('utf8');
  else if (typeof entry.bytes === 'string') text = entry.bytes;
  else if (typeof entry.content === 'string') text = entry.content;
  else if (typeof entry.code === 'string') text = entry.code;
  else throw new Error(`Entrada inválida para gas-syntax-guard en ${entry.name}: falta contenido.`);
  return { name: entry.name, text };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractLineFromStack(error, filename, baseLine = 0) {
  const stack = String(error?.stack || '');
  const re = new RegExp(`${escapeRegExp(filename)}:(\\d+)(?::(\\d+))?`);
  const match = re.exec(stack);
  if (!match) return { line: baseLine + 1, column: 1 };
  return {
    line: baseLine + Number(match[1]),
    column: match[2] ? Number(match[2]) : 1,
  };
}

function scanScript(code, { filename, isGs, baseLine = 0 }) {
  const issues = [];
  const tokens = [];
  const stack = [];
  const parenStack = [];
  let topBraceDepth = 0;
  let allowRegex = true;
  let line = 1 + baseLine;
  let lineStart = 0;
  const len = code.length;
  let i = 0;

  const pushIssue = (kind, message, issueLine, column, token = '') => {
    issues.push({ file: filename, line: issueLine, column, kind, message, ...(token ? { token } : {}) });
  };

  const currentBraceDepth = () => (stack.length ? stack[stack.length - 1].braceDepth : topBraceDepth);

  const advanceLine = (index) => {
    line++;
    lineStart = index + 1;
  };

  const scanString = (start, quote) => {
    let j = start + 1;
    while (j < len) {
      const ch = code[j];
      if (ch === '\\') {
        if (code[j + 1] === '\r' && code[j + 2] === '\n') {
          advanceLine(j + 2);
          j += 3;
        } else if (code[j + 1] === '\n' || code[j + 1] === '\r') {
          advanceLine(j + 1);
          j += 2;
        } else {
          j += 2;
        }
        continue;
      }
      if (ch === '\n' || ch === '\r') return j;
      if (ch === quote) return j + 1;
      j++;
    }
    return j;
  };

  const scanRegex = (start) => {
    let j = start + 1;
    let inClass = false;
    while (j < len) {
      const ch = code[j];
      if (ch === '\n' || ch === '\r') return start + 1;
      if (ch === '\\') {
        if (j + 1 < len && code[j + 1] !== '\n' && code[j + 1] !== '\r') j += 2;
        else j++;
        continue;
      }
      if (ch === '[' && !inClass) {
        inClass = true;
        j++;
        continue;
      }
      if (ch === ']' && inClass) {
        inClass = false;
        j++;
        continue;
      }
      if (ch === '/' && !inClass) {
        j++;
        while (j < len && /[a-zA-Z]/.test(code[j])) j++;
        return j;
      }
      j++;
    }
    return j;
  };

  const scanTemplateSegment = (start) => {
    const segLine = line;
    const segCol = start - lineStart + 1;
    let j = start;
    while (j < len) {
      const ch = code[j];
      if (ch === '\\') {
        if (code[j + 1] === '\r' && code[j + 2] === '\n') {
          advanceLine(j + 2);
          j += 3;
        } else if (code[j + 1] === '\n' || code[j + 1] === '\r') {
          advanceLine(j + 1);
          j += 2;
        } else {
          j += 2;
        }
        continue;
      }
      if (ch === '\n') {
        advanceLine(j);
        j++;
        continue;
      }
      if (ch === '`') {
        tokens.push({ type: 'template', value: '`', line: segLine, column: segCol, braceDepth: currentBraceDepth(), dotPreceded: false });
        allowRegex = false;
        return j + 1;
      }
      if (ch === '$' && code[j + 1] === '{') {
        stack.push({ type: 'templateExpr', braceDepth: 0 });
        tokens.push({ type: 'punct', value: '${', line, column: j - lineStart + 1, braceDepth: currentBraceDepth(), dotPreceded: false });
        allowRegex = true;
        return j + 2;
      }
      j++;
    }
    return j;
  };

  const scanNumber = (start) => {
    const numLine = line;
    const numCol = start - lineStart + 1;
    let j = start;
    if (code[j] === '0' && (code[j + 1] === 'x' || code[j + 1] === 'X')) {
      j += 2;
      while (j < len && /[0-9a-fA-F_]/.test(code[j])) j++;
    } else if (code[j] === '0' && (code[j + 1] === 'b' || code[j + 1] === 'B')) {
      j += 2;
      while (j < len && /[01_]/.test(code[j])) j++;
    } else if (code[j] === '0' && (code[j + 1] === 'o' || code[j + 1] === 'O')) {
      j += 2;
      while (j < len && /[0-7_]/.test(code[j])) j++;
    } else {
      if (code[j] === '.') {
        j++;
        while (j < len && /[0-9_]/.test(code[j])) j++;
      } else {
        while (j < len && /[0-9_]/.test(code[j])) j++;
        if (code[j] === '.' && code[j + 1] !== '.') {
          j++;
          while (j < len && /[0-9_]/.test(code[j])) j++;
        }
      }
      if ((code[j] === 'e' || code[j] === 'E') &&
          (/[0-9_]/.test(code[j + 1] || '') || ((code[j + 1] === '+' || code[j + 1] === '-') && /[0-9_]/.test(code[j + 2] || '')))) {
        j++;
        if (code[j] === '+' || code[j] === '-') j++;
        while (j < len && /[0-9_]/.test(code[j])) j++;
      }
    }
    const raw = code.slice(start, j);
    if (raw.includes('_')) {
      pushIssue('numeric-separator', `Separador numérico no compatible con GAS ES2020 (${raw}).`, numLine, numCol, raw);
    }
    if (code[j] === 'n') {
      const bigRaw = `${raw}n`;
      pushIssue('bigint-literal', `Literal BigInt no compatible con GAS ES2020 (${bigRaw}).`, numLine, numCol, bigRaw);
      j++;
    }
    tokens.push({ type: 'number', value: raw, line: numLine, column: numCol, braceDepth: currentBraceDepth(), dotPreceded: false });
    allowRegex = false;
    return j;
  };

  while (i < len) {
    const ch = code[i];

    // Whitespace & line terminators
    if (ch === '\n') {
      advanceLine(i);
      i++;
      continue;
    }
    if (ch === '\r') {
      if (code[i + 1] === '\n') {
        advanceLine(i + 1);
        i += 2;
      } else {
        advanceLine(i);
        i++;
      }
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\v' || ch === '\f' || ch === '\u00a0' || ch === '\ufeff') {
      i++;
      continue;
    }
    if (ch === '\u2028' || ch === '\u2029') {
      advanceLine(i);
      i++;
      continue;
    }

    // Comments
    if (ch === '/' && code[i + 1] === '/') {
      i += 2;
      while (i < len && code[i] !== '\n' && code[i] !== '\r' && code[i] !== '\u2028' && code[i] !== '\u2029') i++;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2;
      while (i < len) {
        if (code[i] === '*' && code[i + 1] === '/') {
          i += 2;
          break;
        }
        if (code[i] === '\n') advanceLine(i);
        else if (code[i] === '\r' && code[i + 1] !== '\n') advanceLine(i);
        i++;
      }
      continue;
    }

    const tokLine = line;
    const tokCol = i - lineStart + 1;

    // Strings
    if (ch === '\'' || ch === '"') {
      const end = scanString(i, ch);
      tokens.push({ type: 'string', value: ch, line: tokLine, column: tokCol, braceDepth: currentBraceDepth(), dotPreceded: false });
      allowRegex = false;
      i = end;
      continue;
    }

    // Template literals
    if (ch === '`') {
      i = scanTemplateSegment(i + 1);
      continue;
    }

    // Regex literal vs division
    if (ch === '/' && allowRegex && code[i + 1] !== '=') {
      const end = scanRegex(i);
      tokens.push({ type: 'regex', value: '/', line: tokLine, column: tokCol, braceDepth: currentBraceDepth(), dotPreceded: false });
      allowRegex = false;
      i = end;
      continue;
    }

    // Private identifiers / '#'
    if (ch === '#') {
      let j = i + 1;
      while (j < len) {
        const cp = code.codePointAt(j);
        const s = String.fromCodePoint(cp);
        if (!IDENT_PART_RE.test(s)) break;
        j += s.length;
      }
      const priv = code.slice(i, j);
      pushIssue('private-identifier', `Identificador privado no compatible con GAS ES2020 (${priv}).`, tokLine, tokCol, priv);
      tokens.push({ type: 'private', value: priv, line: tokLine, column: tokCol, braceDepth: currentBraceDepth(), dotPreceded: false });
      allowRegex = false;
      i = j;
      continue;
    }

    // Numeric literals
    if ((ch >= '0' && ch <= '9') || (ch === '.' && code[i + 1] >= '0' && code[i + 1] <= '9')) {
      i = scanNumber(i);
      continue;
    }

    // Identifiers & keywords
    const cp = code.codePointAt(i);
    const first = String.fromCodePoint(cp);
    if (IDENT_START_RE.test(first)) {
      let j = i + first.length;
      while (j < len) {
        const nextCp = code.codePointAt(j);
        const nextCh = String.fromCodePoint(nextCp);
        if (!IDENT_PART_RE.test(nextCh)) break;
        j += nextCh.length;
      }
      const ident = code.slice(i, j);
      const prev = tokens[tokens.length - 1];
      const dotPreceded = Boolean(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'));
      tokens.push({ type: 'ident', value: ident, line: tokLine, column: tokCol, braceDepth: currentBraceDepth(), dotPreceded });
      allowRegex = !dotPreceded && REGEX_AFTER_KEYWORDS.has(ident);
      i = j;
      continue;
    }

    // Logical assignment operators (ES2021)
    if ((ch === '?' && code[i + 1] === '?' && code[i + 2] === '=') ||
        (ch === '|' && code[i + 1] === '|' && code[i + 2] === '=') ||
        (ch === '&' && code[i + 1] === '&' && code[i + 2] === '=')) {
      const op = code.slice(i, i + 3);
      pushIssue('logical-assignment', `Operador de asignación lógica ${op} no compatible con GAS ES2020.`, tokLine, tokCol, op);
      tokens.push({ type: 'punct', value: op, line: tokLine, column: tokCol, braceDepth: currentBraceDepth(), dotPreceded: false });
      allowRegex = true;
      i += 3;
      continue;
    }

    // Braces & template interpolation exit
    if (ch === '{') {
      if (stack.length) stack[stack.length - 1].braceDepth++;
      else topBraceDepth++;
      tokens.push({ type: 'punct', value: '{', line: tokLine, column: tokCol, braceDepth: currentBraceDepth(), dotPreceded: false });
      allowRegex = true;
      i++;
      continue;
    }
    if (ch === '}') {
      if (stack.length) {
        if (stack[stack.length - 1].braceDepth === 0) {
          stack.pop();
          tokens.push({ type: 'punct', value: '}', line: tokLine, column: tokCol, braceDepth: currentBraceDepth(), dotPreceded: false });
          i = scanTemplateSegment(i + 1);
          continue;
        }
        stack[stack.length - 1].braceDepth--;
      } else if (topBraceDepth > 0) {
        topBraceDepth--;
      }
      tokens.push({ type: 'punct', value: '}', line: tokLine, column: tokCol, braceDepth: currentBraceDepth(), dotPreceded: false });
      allowRegex = true;
      i++;
      continue;
    }

    // Parentheses & brackets
    if (ch === '(') {
      const prev = tokens[tokens.length - 1];
      const isControl = Boolean(prev && prev.type === 'ident' && !prev.dotPreceded && CONTROL_PAREN_KEYWORDS.has(prev.value));
      parenStack.push(isControl);
      tokens.push({ type: 'punct', value: '(', line: tokLine, column: tokCol, braceDepth: currentBraceDepth(), dotPreceded: false });
      allowRegex = true;
      i++;
      continue;
    }
    if (ch === ')') {
      const isControl = parenStack.length ? parenStack.pop() : false;
      tokens.push({ type: 'punct', value: ')', line: tokLine, column: tokCol, braceDepth: currentBraceDepth(), dotPreceded: false });
      allowRegex = isControl;
      i++;
      continue;
    }
    if (ch === ']') {
      tokens.push({ type: 'punct', value: ']', line: tokLine, column: tokCol, braceDepth: currentBraceDepth(), dotPreceded: false });
      allowRegex = false;
      i++;
      continue;
    }

    // Optional chaining `?.` (only when not `a?.0:1`)
    if (ch === '?' && code[i + 1] === '.' && !(code[i + 2] >= '0' && code[i + 2] <= '9')) {
      tokens.push({ type: 'punct', value: '?.', line: tokLine, column: tokCol, braceDepth: currentBraceDepth(), dotPreceded: false });
      allowRegex = false;
      i += 2;
      continue;
    }

    // Multi-char operators
    const three = code.slice(i, i + 3);
    if (three === '...' || three === '===' || three === '!==' || three === '>>>' ||
        three === '<<=' || three === '>>=' || three === '**=') {
      tokens.push({ type: 'punct', value: three, line: tokLine, column: tokCol, braceDepth: currentBraceDepth(), dotPreceded: false });
      allowRegex = true;
      i += 3;
      continue;
    }
    if (code.slice(i, i + 4) === '>>>=') {
      tokens.push({ type: 'punct', value: '>>>=', line: tokLine, column: tokCol, braceDepth: currentBraceDepth(), dotPreceded: false });
      allowRegex = true;
      i += 4;
      continue;
    }

    const two = code.slice(i, i + 2);
    if (two === '++' || two === '--') {
      tokens.push({ type: 'punct', value: two, line: tokLine, column: tokCol, braceDepth: currentBraceDepth(), dotPreceded: false });
      allowRegex = false;
      i += 2;
      continue;
    }
    if (two === '??' || two === '||' || two === '&&' || two === '==' || two === '!=' ||
        two === '<=' || two === '>=' || two === '<<' || two === '>>' || two === '**' ||
        two === '=>' || two === '+=' || two === '-=' || two === '*=' || two === '/=' ||
        two === '%=' || two === '&=' || two === '|=' || two === '^=') {
      tokens.push({ type: 'punct', value: two, line: tokLine, column: tokCol, braceDepth: currentBraceDepth(), dotPreceded: false });
      allowRegex = true;
      i += 2;
      continue;
    }

    // Single-char punctuators
    tokens.push({ type: 'punct', value: ch, line: tokLine, column: tokCol, braceDepth: currentBraceDepth(), dotPreceded: false });
    allowRegex = ch !== '.';
    i++;
  }

  // Token-level structural and API checks
  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    const next = tokens[idx + 1];
    const next2 = tokens[idx + 2];
    const next3 = tokens[idx + 3];

    if (tok.type !== 'ident') continue;

    // Class static initialization block: static { ... }
    if (tok.value === 'static' && !tok.dotPreceded && next?.type === 'punct' && next.value === '{') {
      pushIssue('static-block', 'Bloque static { ... } no compatible con GAS ES2020.', tok.line, tok.column, 'static {');
      continue;
    }

    // import / export / top-level await
    if (!tok.dotPreceded) {
      if (tok.value === 'import') {
        if (next?.type === 'punct' && next.value === '.' && next2?.type === 'ident' && next2.value === 'meta') {
          pushIssue('import-meta', 'import.meta no es compatible con GAS.', tok.line, tok.column, 'import.meta');
          continue;
        }
        if (next?.type === 'punct' && next.value === '(') {
          pushIssue('dynamic-import', 'import() dinámico no es compatible con GAS.', tok.line, tok.column, 'import(');
          continue;
        }
        if (isGs && next?.value !== ':') {
          pushIssue('esm-keyword', 'Palabra clave import no permitida en archivos .gs.', tok.line, tok.column, 'import');
          continue;
        }
      }
      if (isGs && tok.value === 'export' && next?.value !== ':') {
        pushIssue('esm-keyword', 'Palabra clave export no permitida en archivos .gs.', tok.line, tok.column, 'export');
        continue;
      }
      if (isGs && tok.value === 'await' && tok.braceDepth === 0 && next?.value !== ':') {
        pushIssue('top-level-await', 'await a nivel raíz no permitido en archivos .gs.', tok.line, tok.column, 'await');
        continue;
      }
    }

    // Absent GAS V8 APIs: Object.hasOwn / Object.groupBy / Map.groupBy / Promise.any / Promise.withResolvers
    if (!tok.dotPreceded && next?.type === 'punct' && (next.value === '.' || next.value === '?.') && next2?.type === 'ident') {
      const pair = `${tok.value}.${next2.value}`;
      if (pair === 'Object.hasOwn' || pair === 'Object.groupBy' || pair === 'Map.groupBy' ||
          pair === 'Promise.any' || pair === 'Promise.withResolvers') {
        pushIssue('unsupported-api', `API ${pair} no disponible en GAS V8 clásico.`, tok.line, tok.column, pair);
        continue;
      }
    }

    // Absent prototype methods: .replaceAll(, .at(, .findLast(, .findLastIndex(, .toSorted(, .toReversed(, .toSpliced(
    if (tok.dotPreceded && ABSENT_METHODS.has(tok.value) &&
        (next?.value === '(' || (next?.value === '?.' && next2?.value === '('))) {
      pushIssue('unsupported-api', `Método .${tok.value}() no disponible en GAS V8 clásico.`, tok.line, tok.column, `.${tok.value}(`);
      continue;
    }

    // structuredClone
    if (tok.value === 'structuredClone' && next?.value !== ':' &&
        (!tok.dotPreceded || GLOBAL_OBJECTS.has(tokens[idx - 2]?.value))) {
      pushIssue('unsupported-api', 'API structuredClone no disponible en GAS V8 clásico.', tok.line, tok.column, 'structuredClone');
      continue;
    }

    // Error(..., { cause })
    if (ERROR_CONSTRUCTORS.has(tok.value) && !tok.dotPreceded && next?.value === '(') {
      let pDepth = 0;
      let bDepth = 0;
      let kDepth = 0;
      let argIndex = 0;
      for (let scan = idx + 1; scan < tokens.length; scan++) {
        const cur = tokens[scan];
        if (cur.value === '(') {
          pDepth++;
        } else if (cur.value === ')') {
          pDepth--;
          if (pDepth === 0) break;
        } else if (pDepth === 1) {
          if (cur.value === '{' || cur.value === '${') bDepth++;
          else if (cur.value === '}') bDepth--;
          else if (cur.value === '[') kDepth++;
          else if (cur.value === ']') kDepth--;
          else if (cur.value === ',' && bDepth === 0 && kDepth === 0) argIndex++;
          else if (argIndex === 1 && bDepth === 1 && kDepth === 0 &&
              cur.type === 'ident' && cur.value === 'cause') {
            const pTok = tokens[scan - 1];
            const nTok = tokens[scan + 1];
            if ((pTok?.value === '{' || pTok?.value === ',') &&
                (nTok?.value === ':' || nTok?.value === ',' || nTok?.value === '}')) {
              pushIssue('unsupported-api', `${tok.value}(..., { cause }) no disponible en GAS V8 clásico.`,
                cur.line, cur.column, 'cause');
              break;
            }
          }
        }
      }
    }
  }

  return issues;
}

function scanGasCompatibility(files) {
  if (!Array.isArray(files)) throw new Error('scanGasCompatibility requiere un arreglo de archivos.');
  const normalized = files.map(normalizeFileInput);
  const issues = [];
  const sharedContext = vm.createContext({});

  for (const { name, text } of normalized) {
    if (name.endsWith('.gs')) {
      issues.push(...scanScript(text, { filename: name, isGs: true, baseLine: 0 }));
      let compiled;
      try {
        compiled = new vm.Script(text, { filename: name });
      } catch (error) {
        const loc = extractLineFromStack(error, name);
        issues.push({
          file: name,
          line: loc.line,
          column: loc.column,
          kind: 'syntax-error',
          message: error.message,
        });
        continue;
      }
      try {
        compiled.runInContext(sharedContext);
      } catch (error) {
        const loc = extractLineFromStack(error, name);
        const isSyntax = error instanceof SyntaxError || error?.name === 'SyntaxError';
        issues.push({
          file: name,
          line: loc.line,
          column: loc.column,
          kind: isSyntax ? 'global-collision' : 'top-level-error',
          message: error.message,
        });
      }
      continue;
    }

    if (name.endsWith('.html')) {
      const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
      let match;
      let blockIdx = 0;
      while ((match = scriptRe.exec(text)) !== null) {
        const body = match[2];
        if (!body.trim()) continue;
        const headerLen = 7 + match[1].length + 1;
        const prefix = text.slice(0, match.index + headerLen);
        const baseLine = (prefix.match(/\n/g) || []).length;
        const blockName = `${name}#script[${blockIdx++}]`;
        issues.push(...scanScript(body, { filename: name, isGs: false, baseLine }));
        try {
          new vm.Script(body, { filename: blockName });
        } catch (error) {
          const loc = extractLineFromStack(error, blockName, baseLine);
          issues.push({
            file: name,
            line: loc.line,
            column: loc.column,
            kind: 'syntax-error',
            message: error.message,
          });
        }
      }
    }
  }

  return { ok: issues.length === 0, issues };
}

function assertGasCompatibility(files) {
  const result = scanGasCompatibility(files);
  if (!result.ok) {
    const summary = result.issues
      .map(item => `${item.file}:${item.line}:${item.column} [${item.kind}] ${item.message}`)
      .join('\n');
    const error = new Error(`Incompatibilidad sintáctica GAS detectada:\n${summary}`);
    error.code = 'GAS_COMPATIBILITY';
    error.issues = result.issues;
    throw error;
  }
  return result;
}

module.exports = { scanGasCompatibility, assertGasCompatibility };
