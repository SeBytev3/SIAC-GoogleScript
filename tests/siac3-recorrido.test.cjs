'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { inflateRawSync, inflateSync } = require('node:zlib');
const { validateEvidenceAsync } = require('../scripts/evidence-store.cjs');

test('los dos PDF sintéticos de evidencia tienen una página y contenidos distintos', async () => {
  const { original, replacement } = require('../scripts/siac3-example-fixture.cjs').makeEvidencePair();
  for (const [pdf, marker] of [[original, 'EVIDENCIA SINTETICA ORIGINAL'], [replacement, 'EVIDENCIA SINTETICA REEMPLAZO']]) {
    assert.equal((await validateEvidenceAsync(pdf, { fileName: 'evidencia.pdf' })).mimeType, 'application/pdf');
    const source = pdf.toString('ascii');
    assert.match(source, /\/Type \/Pages .*\/Count 1/);
    assert.match(source, /\/Type \/Page\b.*\/Contents \d+ 0 R/);
    assert.ok(source.includes(`(${marker}) Tj`));
    assert.ok(source.includes('(SOLO PILOTO - NO INSTITUCIONAL) Tj'));
  }
  assert.notDeepEqual(original, replacement);
});

function wordXml(bytes) {
  assert.equal(bytes.readUInt32LE(0), 0x04034b50, 'cabecera ZIP de DOCX');
  assert.equal(bytes.readUInt32LE(bytes.length - 22), 0x06054b50, 'directorio ZIP de DOCX');
  for (let pos = 0; pos + 30 <= bytes.length && bytes.readUInt32LE(pos) === 0x04034b50;) {
    const method = bytes.readUInt16LE(pos + 8);
    const size = bytes.readUInt32LE(pos + 18);
    const nameEnd = pos + 30 + bytes.readUInt16LE(pos + 26);
    const start = nameEnd + bytes.readUInt16LE(pos + 28);
    const name = bytes.toString('utf8', pos + 30, nameEnd);
    if (name === 'word/document.xml') {
      assert.ok(method === 0 || method === 8);
      const body = bytes.subarray(start, start + size);
      return (method === 8 ? inflateRawSync(body) : body).toString('utf8');
    }
    pos = start + size;
  }
  assert.fail('Falta word/document.xml');
}

// Reads printed text in this synthetic Chromium specimen (classic objects,
// Flate page streams and Identity-H fonts), not arbitrary uploaded PDFs.
function chromiumPageText(bytes) {
  const objects = new Map([...bytes.toString('latin1').matchAll(/(?:^|\n)(\d+) 0 obj\r?\n([\s\S]*?)\r?\nendobj/g)]
    .map(match => [match[1], match[2]]));
  function stream(id) {
    const match = /^([\s\S]*?)\bstream\r?\n([\s\S]*)\r?\nendstream$/.exec(objects.get(id) ?? '');
    assert.ok(match, `Falta el stream PDF ${id}`);
    return match[1].includes('/FlateDecode') ? inflateSync(Buffer.from(match[2], 'latin1')).toString('latin1') : match[2];
  }
  function codeMap(font) {
    const ref = /\/ToUnicode\s+(\d+) 0 R/.exec(objects.get(font));
    if (!ref) return new Map();
    const map = new Map();
    const hex = value => Number.parseInt(value, 16);
    const text = value => Buffer.from(value, 'hex').swap16().toString('utf16le');
    for (const segment of stream(ref[1]).matchAll(/beginbf(char|range)\s+([\s\S]*?)endbf\1/g)) {
      if (segment[1] === 'char') {
        for (const [, code, value] of segment[2].matchAll(/<([\da-f]+)>\s*<([\da-f]+)>/gi)) map.set(hex(code), text(value));
      } else {
        for (const [, from, to, value] of segment[2].matchAll(/<([\da-f]+)>\s*<([\da-f]+)>\s*(<[\da-f]+>|\[[^\]]*\])/gi)) {
          const values = [...value.matchAll(/<([\da-f]+)>/gi)].map(match => match[1]);
          for (let code = hex(from); code <= hex(to); code++) {
            const offset = code - hex(from);
            map.set(code, value.startsWith('[') ? text(values[offset]) : String.fromCodePoint(hex(values[0]) + offset));
          }
        }
      }
    }
    return map;
  }
  const pages = [...objects.values()].filter(value => /^<<\s*\/Type \/Page\b/.test(value));
  return pages.map(page => {
    const fonts = /\/Font\s*<<([^>]*)>>/.exec(page)?.[1] ?? '';
    const encodings = new Map([...fonts.matchAll(/\/(F\d+)\s+(\d+) 0 R/g)]
      .map(([, label, id]) => [label, codeMap(id)]));
    const contents = stream(/\/Contents\s+(\d+) 0 R/.exec(page)?.[1]);
    return [...contents.matchAll(/\bBT\b([\s\S]*?)\bET\b/g)].map(([, block]) => {
      let encoding;
      let line = '';
      for (const [, font, glyphs] of block.matchAll(/\/(F\d+)\s+[\d.]+\s+Tf\b|(<[\da-f]+>|\[[^\]]*\])\s+T[Jj]\b/gi)) {
        if (font) encoding = encodings.get(font);
        else for (const [, word] of glyphs.matchAll(/<([\da-f]+)>/gi)) {
          for (const code of word.match(/.{4}/g) ?? []) line += encoding?.get(Number.parseInt(code, 16)) ?? '\uFFFD';
        }
      }
      return line;
    }).join('\n');
  });
}

test('recorrido HTTP situacional: devuelve, reemplaza solo A y congela las versiones y decisiones de la consolidación',
  { timeout: 120_000 }, async () => {
    const { runExample } = require('../scripts/generate-siac3-example.cjs');
    const { files, firstEdition, finalEdition, correction, repeatedDocx, repeatedPdf } = await runExample();
    assert.deepEqual([...files.keys()].sort(), [
      'evidencia-sintetica-original.pdf',
      'evidencia-sintetica-reemplazo.pdf',
      'situacional-siac3-sintetico.docx',
      'situacional-siac3-sintetico.modelo.json',
      'situacional-siac3-sintetico.pdf',
    ]);
    const model = JSON.parse(files.get('situacional-siac3-sintetico.modelo.json'));
    assert.match(model.notice, /SOLO PILOTO.*NO INSTITUCIONAL/);
    assert.equal(model.editionState, 'Consolidado');
    assert.equal(model.editionId, finalEdition.editionId);
    assert.equal(model.documentYear, 2025);
    assert.equal(model.sections.length, 9);
    assert.equal(model.sections.flatMap(section => section.tables).length, 4);
    assert.deepEqual(firstEdition.decisions.map(decision => decision.transition), ['return']);
    assert.deepEqual(finalEdition.decisions.map(decision => decision.transition), ['validate', 'approve', 'consolidate']);
    assert.deepEqual(correction.decisions, []);
    assert.equal(correction.predecessorEditionId, finalEdition.editionId);
    const original = model.evidenceIndex.find(item => item.metadata?.code === 'EV-SINT-01');
    const replacement = model.evidenceIndex.find(item => item.metadata?.code === 'EV-SINT-02');
    assert.equal(original.evidenceId, replacement.evidenceId);
    assert.notEqual(original.versionId, replacement.versionId);
    assert.deepEqual(original.currentSectionIds, ['p283']);
    assert.deepEqual(replacement.currentSectionIds, ['p101']);

    const xml = wordXml(files.get('situacional-siac3-sintetico.docx'));
    assert.match(xml, /SOLO PILOTO.*NO INSTITUCIONAL/);
    assert.match(xml, /Narrativa ficticia revisada/);
    assert.match(xml, /Persona ficticia SIAC 3/);
    assert.match(xml, /Fuente sintética SIAC 3/);
    assert.match(xml, /Evidencia sintética original/);
    assert.match(xml, /Evidencia sintética reemplazo/);
    assert.doesNotMatch(xml, /Narrativa ficticia inicial|Texto nuevo de la corrección/);
    assert.equal(wordXml(repeatedDocx), xml, 'Word conserva el contenido al editar la corrección');

    const pdfBytes = files.get('situacional-siac3-sintetico.pdf');
    const pdf = pdfBytes.toString('latin1');
    assert.match(pdf, /^%PDF-1\.\d/);
    assert.match(pdf, /\/Type\s*\/Pages\b/);
    assert.ok((pdf.match(/\/Type\s*\/Page\b/g) ?? []).length >= 2, 'PDF con portada y contenido');
    const xref = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(pdf);
    assert.ok(xref, 'tráiler PDF completo');
    assert.equal(pdf.slice(Number(xref[1]), Number(xref[1]) + 4), 'xref');
    const printedPages = chromiumPageText(pdfBytes);
    assert.match(printedPages[0], /SOLO PILOTO.*NO INSTITUCIONAL/);
    assert.match(printedPages.join('\n'), /Narrativa ficticia revisada/);
    assert.match(printedPages.join('\n'), /Evidencia sintética original/);
    assert.match(printedPages.join('\n'), /Evidencia sintética reemplazo/);
    assert.deepEqual(chromiumPageText(repeatedPdf), printedPages, 'PDF conserva el texto paginado; no compara timestamps');
  });

test('el generador exige ruta de salida explícita y no crea una muestra por defecto', () => {
  const script = resolve(__dirname, '../scripts/generate-siac3-example.cjs');
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 8_000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Uso: node scripts\/generate-siac3-example\.cjs <directorio-nuevo>/);
});
