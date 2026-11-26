'use strict';

const { execFile, spawn } = require('node:child_process');
const { constants } = require('node:fs');
const { access, mkdtemp, readFile, rm, stat, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { delimiter, isAbsolute, join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const {
  DRAFT_STATUS, MISSING_CONTENT, MISSING_ROWS, INCOMPLETE_TABLE,
  cleanText, escapeText, metadata, headingLevel, sectionDetails, documentStatus, editionReferences, editionTable, tableData,
} = require('./export-local-content.cjs');

// Escape CSS strings as well as the enclosing HTML raw-text context.
const cssText = value => cleanText(value).replace(/["\\<>\r\n\f]/g, char => `\\${char.codePointAt(0).toString(16)} `);
const printCss = notice => `
  @page {
    size: A4;
    margin: 22mm 22mm 24mm;
    @bottom-left {
      content: "${cssText(notice)}";
      font: bold 9pt Arial, "Liberation Sans", sans-serif;
      color: #002642;
    }
    @bottom-right {
      content: counter(page);
      font: 9pt Arial, "Liberation Sans", sans-serif;
      color: #5f5e5e;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; color: #002642; font: 11pt/1.44 Arial, "Liberation Sans", sans-serif;
    print-color-adjust: exact; -webkit-print-color-adjust: exact; overflow-wrap: anywhere; }
  .cover img { display: block; width: 135.45mm; max-width: 100%; height: auto; margin-bottom: 16mm; }
  .status { display: inline-block; border-left: 4px solid #80ba27; padding-left: 3mm; }
  h1 { font-size: 27pt; line-height: 1.14; padding-bottom: 5mm; border-bottom: 2pt solid #00acc9; }
  dl { margin-top: 12mm; }
  .meta { display: grid; grid-template-columns: 47mm 1fr; gap: 4mm; margin: 0 0 3mm; }
  dt { font-weight: bold; } dd { margin: 0; }
  main { break-before: page; }
  section + section { margin-top: 6mm; }
  h2, h3, h4, h5, .label { break-after: avoid; margin: 0 0 2mm; line-height: 1.25; white-space: pre-wrap; }
  h2 { font-size: 17pt; } h3 { font-size: 15pt; } h4 { font-size: 13pt; } h5 { font-size: 11pt; }
  p { margin: 0 0 2mm; orphans: 2; widows: 2; }
  .content { white-space: pre-wrap; }
  .detail, .notice { color: #5f5e5e; }
  .label { font-weight: bold; }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; margin-bottom: 3mm; }
  caption { text-align: left; font-weight: bold; margin-bottom: 2mm; }
  thead { display: table-header-group; }
  tr { break-inside: avoid; }
  td, th { text-align: left; vertical-align: top; border: 0.5pt solid #5f5e5e; padding: 1.4mm 2mm; white-space: pre-wrap; }
  th { background: #002642; color: white; }
  ul { margin: 0 0 2mm; padding-left: 6mm; }
`;

function printTable(table) {
  const { columns, headers, rows } = tableData(table);
  const title = escapeText(table.title);
  const limitations = table.headingNotice ? `<p class="notice">${escapeText(table.headingNotice)}</p>` : '';
  const notice = !rows.length ? MISSING_ROWS : table.incomplete ? INCOMPLETE_TABLE : '';
  if (!columns) return `${title ? `<p class="label">${title}</p>` : ''}<p class="notice">${MISSING_ROWS}</p>`;
  const header = headers.length ? `<thead><tr>${headers.map(cell =>
    `<th scope="col">${escapeText(cell)}</th>`).join('')}</tr></thead>` : '';
  const body = rows.map(row => `<tr>${row.map(cell => `<td>${escapeText(cell)}</td>`).join('')}</tr>`).join('');
  return `${limitations}<table>${title ? `<caption>${title}</caption>` : ''}${header}<tbody>${body}</tbody></table>${
    notice ? `<p class="notice">${notice}</p>` : ''
  }`;
}

function printSection(section, model, references) {
  const tag = `h${headingLevel(section.depth) + 1}`;
  const details = sectionDetails(section).map(([label, value]) =>
    `<p class="detail"><strong>${label}:</strong> ${escapeText(value)}</p>`).join('');
  const content = cleanText(section.content).trim()
    ? `<p class="content">${escapeText(section.content)}</p>`
    : `<p class="notice">${MISSING_CONTENT}</p>`;
  const list = references.length
    ? `<p class="label">Referencias</p><ul>${references.map(value => `<li>${escapeText(value)}</li>`).join('')}</ul>`
    : '';
  return `<section><${tag}>${escapeText(section.heading)}</${tag}>${details}${content}${
    (section.tables ?? []).map(table => printTable(editionTable(table, section, model))).join('')
  }${list}</section>`;
}

function buildPrintHtml(model, logo) {
  const image = logo
    ? `<img src="data:image/png;base64,${logo.toString('base64')}" width="2322" height="246" alt="Universidad Cooperativa de Colombia">`
    : '';
  const title = escapeText(model.title);
  const fields = metadata(model).map(([label, value]) =>
    `<div class="meta"><dt>${label}</dt><dd>${escapeText(value)}</dd></div>`).join('');
  const refs = editionReferences(model);
  const annexes = model.notice ? `<section><h2>Índice de anexos</h2>${refs.index.length
    ? `<ul>${refs.index.map(value => `<li>${escapeText(value)}</li>`).join('')}</ul>` : '<p>[Sin anexos vinculados]</p>'}</section>` : '';
  const content = model.sections.length || annexes
    ? `<main>${model.sections.map(section => printSection(section, model, refs.section(section))).join('')}${annexes}</main>` : '';
  return `<!doctype html>
<html lang="es-CO"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${title}</title><style>${printCss(model.notice || DRAFT_STATUS)}</style></head>
<body><header class="cover">${image}<strong class="status">${escapeText(documentStatus(model))}</strong><h1>${title}</h1><dl>${fields}</dl></header>
${content}</body></html>`;
}

function browserCandidates() {
  const { platform, env } = process;
  if (platform === 'win32') {
    const roots = new Set([env['ProgramFiles(x86)'], env.ProgramFiles, env.ProgramW6432, env.LOCALAPPDATA,
      'C:\\Program Files (x86)', 'C:\\Program Files'].filter(Boolean));
    return [...roots].flatMap(root => [
      join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(root, 'Chromium', 'Application', 'chrome.exe'),
    ]);
  }
  if (platform === 'darwin') {
    const apps = ['/Applications', ...(env.HOME ? [join(env.HOME, 'Applications')] : [])];
    return apps.flatMap(root => [
      join(root, 'Google Chrome.app/Contents/MacOS/Google Chrome'),
      join(root, 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
      join(root, 'Chromium.app/Contents/MacOS/Chromium'),
    ]);
  }
  const directories = new Set(['/usr/bin', '/usr/local/bin', '/snap/bin', '/opt/google/chrome',
    ...(env.PATH ?? '').split(delimiter).filter(isAbsolute)]);
  return [...directories].flatMap(dir => ['chromium', 'chromium-browser', 'google-chrome',
    'google-chrome-stable', 'microsoft-edge', 'microsoft-edge-stable', 'chrome'].map(name => join(dir, name)));
}

function exportError(code, message, cause) {
  const error = new Error(message, { cause });
  error.code = code;
  return error;
}

async function findBrowser() {
  const configured = process.env.SIAC_CHROMIUM;
  const candidates = configured ? [resolve(configured)] : browserCandidates();
  for (const path of candidates) {
    try {
      if (!(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return path;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
  throw exportError('CHROMIUM_NOT_FOUND',
    'No se encontró un Chromium, Chrome o Edge ejecutable. Indique su ruta en SIAC_CHROMIUM o exporte en DOCX.');
}

function terminateBrowser(child) {
  if (process.platform === 'win32') {
    const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    return new Promise(resolve => {
      execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { timeout: 5000, windowsHide: true }, error => {
        if (error) child.kill('SIGKILL');
        resolve();
      });
    });
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') child.kill('SIGKILL');
  }
  return Promise.resolve();
}

function runBrowser(executable, directory, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: directory,
      env: { ...process.env, TMPDIR: directory, TMP: directory, TEMP: directory },
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: 'ignore',
    });
    let termination;
    const timer = setTimeout(() => {
      if (child.pid) termination = terminateBrowser(child);
    }, 30_000);
    child.once('error', error => {
      clearTimeout(timer);
      reject(exportError('PDF_RENDER_FAILED', 'No se pudo iniciar Chromium para exportar el PDF.', error));
    });
    child.once('close', async code => {
      clearTimeout(timer);
      if (termination) {
        await termination;
        reject(exportError('PDF_RENDER_TIMEOUT', 'Chromium superó el tiempo límite de 30 segundos al exportar el PDF.'));
      } else if (code !== 0) {
        reject(exportError('PDF_RENDER_FAILED', 'Chromium no pudo exportar el PDF. Revise la instalación o exporte en DOCX.'));
      } else {
        resolve();
      }
    });
  });
}

async function renderPdf(model, logo) {
  const executable = await findBrowser();
  const directory = await mkdtemp(join(tmpdir(), 'siac-export-'));
  try {
    const html = join(directory, 'report.html');
    const pdf = join(directory, 'report.pdf');
    await writeFile(html, buildPrintHtml(model, logo), { mode: 0o600 });
    await runBrowser(executable, directory, [
      // Windows Edge otherwise relaunches and exits before writing the PDF.
      ...(process.platform === 'win32' ? ['--edge-skip-compat-layer-relaunch'] : []),
      '--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--no-service-autorun',
      '--disable-background-networking', '--disable-component-update', '--disable-default-apps',
      '--disable-background-mode', '--disable-sync', '--disable-extensions',
      '--disable-component-extensions-with-background-pages', '--disable-domain-reliability', '--disable-breakpad',
      '--disable-crash-reporter', '--disable-client-side-phishing-detection', '--disable-quic',
      '--disable-features=OptimizationHints,MediaRouter,Translate,AutofillServerCommunication,DnsOverHttps',
      '--metrics-recording-only', '--no-pings',
      // Local file navigation works without falling back to direct remote connections.
      '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=<-loopback>', '--host-resolver-rules=MAP * ~NOTFOUND',
      `--user-data-dir=${join(directory, 'profile')}`, '--no-pdf-header-footer',
      `--print-to-pdf=${pdf}`, pathToFileURL(html).href,
    ]);
    const bytes = await readFile(pdf).catch(error => {
      throw exportError('PDF_RENDER_FAILED', 'Chromium terminó sin generar el archivo PDF.', error);
    });
    if (bytes.toString('ascii', 0, 5) !== '%PDF-' || !bytes.subarray(-1024).includes('%%EOF')) {
      throw exportError('PDF_RENDER_FAILED', 'Chromium no generó un PDF válido.');
    }
    return bytes;
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
}

module.exports = { buildPrintHtml, renderPdf };
