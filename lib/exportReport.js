/**
 * Audit Exception Report Exporter & Web Crypto SHA-256 Fingerprinting for Vela Recon.
 * Zero-dependency ES module (Node 18+ & modern browsers).
 */

import { getCurrencyDecimals } from './csvParser.js';
import { RECON_STATUS } from './reconEngine.js';

const FORMULA_TRIGGER_RE = /^(?:[=+\-@\t\r\n]|[ \t\r\n]+[=+\-@])/;
const ALLOWED_BADGE_STATUSES = new Set(Object.values(RECON_STATUS));

/**
 * Compute lowercase 64-char SHA-256 hex digest using Web Crypto API (`crypto.subtle`).
 */
export async function sha256Hex(input) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== 'function') {
    throw new Error('Web Crypto subtle.digest is unavailable');
  }

  let bytes;
  if (typeof input === 'string') {
    bytes = new TextEncoder().encode(input);
  } else if (input instanceof Uint8Array) {
    bytes = input;
  } else if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else if (ArrayBuffer.isView(input)) {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else {
    throw new TypeError('sha256Hex expects a string, Uint8Array, or ArrayBuffer');
  }

  const hashBuffer = await subtle.digest('SHA-256', bytes);
  const hashBytes = new Uint8Array(hashBuffer);
  let hex = '';
  for (let i = 0; i < hashBytes.length; i += 1) {
    hex += hashBytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Neutralize spreadsheet formula injection on string cells by prefixing `'`.
 * Numeric values (typeof === 'number') are serialized cleanly without altering negative signs.
 */
export function sanitizeCsvCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  const str = String(value);
  if (FORMULA_TRIGGER_RE.test(str)) {
    return `'${str}`;
  }
  return str;
}

/**
 * RFC 4180 CSV field quoting.
 */
export function encodeCsvField(value) {
  const safe = sanitizeCsvCell(value);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/**
 * Build an RFC 4180 Exceptions CSV containing mismatches, missing rows, and duplicates.
 * Applies formula-injection neutralization on string cells.
 */
export function buildExceptionsCsv(result, options = {}) {
  const { includeFuzzy = false } = options;
  const records = Array.isArray(result?.records) ? result.records : [];

  const targetRecords = records.filter((rec) => {
    if (rec.status === RECON_STATUS.EXACT_MATCH) return false;
    if (rec.status === RECON_STATUS.FUZZY_MATCH) return Boolean(includeFuzzy);
    return true;
  });

  const headers = [
    'status',
    'transaction_id',
    'matched_id_b',
    'currency',
    'amount_a',
    'amount_b',
    'delta',
    'date_a',
    'date_b',
    'count_a',
    'count_b',
    'hint',
  ];

  const lines = [headers.map(encodeCsvField).join(',')];

  for (const rec of targetRecords) {
    const row = [
      rec.status || '',
      rec.id || '',
      rec.idB ?? rec.rowB?.id ?? '',
      rec.currency || '',
      rec.amountA ?? '',
      rec.amountB ?? '',
      rec.deltaAmount ?? '',
      rec.rowA?.rawDate || '',
      rec.rowB?.rawDate || '',
      rec.countA ?? (rec.rowA ? 1 : 0),
      rec.countB ?? (rec.rowB ? 1 : 0),
      rec.hint || '',
    ];
    lines.push(row.map(encodeCsvField).join(','));
  }

  return lines.join('\r\n');
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatNumber(val, decimals = 2) {
  if (val === null || val === undefined || val === '') return '—';
  if (typeof val === 'number') {
    const dec =
      typeof decimals === 'number' && Number.isInteger(decimals) && decimals >= 0
        ? decimals
        : 2;
    return val.toFixed(dec);
  }
  return String(val);
}

/**
 * Generate a self-contained printable HTML Audit Report with SHA-256 hashes of File A & File B.
 */
export function buildAuditHtmlSummary(result, meta = {}) {
  const summary = result?.summary || {};
  const records = Array.isArray(result?.records) ? result.records : [];
  const maxRows = typeof meta.maxRows === 'number' ? meta.maxRows : 200;

  const exceptions = records.filter(
    (r) => r.status !== RECON_STATUS.EXACT_MATCH && r.status !== RECON_STATUS.FUZZY_MATCH
  );
  const displayedExceptions = exceptions.slice(0, maxRows);

  const generatedAt = meta.generatedAt || new Date().toISOString();
  const fileAName = meta.fileAName || 'File A';
  const fileBName = meta.fileBName || 'File B';
  const hashA = meta.hashA || 'Not provided';
  const hashB = meta.hashB || 'Not provided';
  const title = meta.title || 'Vela Recon — Audit Reconciliation Report';

  const summaryDecimals = summary.decimals ?? 2;
  const currencyRows = Object.entries(summary.currencyBreakdown || {})
    .map(([code, c]) => {
      const dec = c.decimals ?? getCurrencyDecimals(code, 2);
      return `
        <tr>
          <td>${escapeHtml(code)}</td>
          <td class="num">${escapeHtml(formatNumber(c.volumeA, dec))}</td>
          <td class="num">${escapeHtml(formatNumber(c.volumeB, dec))}</td>
          <td class="num">${escapeHtml(formatNumber(c.netVariance, dec))}</td>
        </tr>`;
    })
    .join('');

  const exceptionRows =
    displayedExceptions.length === 0
      ? `<tr><td colspan="7" class="empty">No exceptions detected. All records reconciled cleanly.</td></tr>`
      : displayedExceptions
          .map((rec) => {
            const safeStatus = ALLOWED_BADGE_STATUSES.has(rec.status) ? rec.status : 'unknown';
            const dec = rec.decimals ?? 2;
            const decA = rec.rowA?.decimals ?? dec;
            const decB = rec.rowB?.decimals ?? dec;
            return `
        <tr>
          <td><span class="badge badge-${safeStatus}">${escapeHtml(rec.status)}</span></td>
          <td class="mono">${escapeHtml(rec.id || '—')}</td>
          <td>${escapeHtml(rec.currency || '—')}</td>
          <td class="num">${escapeHtml(formatNumber(rec.amountA, decA))}</td>
          <td class="num">${escapeHtml(formatNumber(rec.amountB, decB))}</td>
          <td class="num">${escapeHtml(formatNumber(rec.deltaAmount, dec))}</td>
          <td>${escapeHtml(rec.hint || '')}</td>
        </tr>`;
          })
          .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0f172a; margin: 0; padding: 24px; line-height: 1.45; }
    header { border-bottom: 2px solid #0f172a; padding-bottom: 12px; margin-bottom: 20px; }
    h1 { font-size: 20px; margin: 0 0 4px 0; }
    .meta { font-size: 12px; color: #475569; }
    .hashes { background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 6px; padding: 12px; margin-bottom: 20px; font-size: 12px; }
    .hashes div { margin: 4px 0; word-break: break-all; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 20px; }
    .card { border: 1px solid #cbd5e1; border-radius: 6px; padding: 10px 12px; }
    .card .label { font-size: 11px; text-transform: uppercase; color: #64748b; }
    .card .val { font-size: 18px; font-weight: 700; margin-top: 2px; }
    h2 { font-size: 15px; margin: 20px 0 8px 0; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; margin-bottom: 16px; }
    th, td { border: 1px solid #cbd5e1; padding: 6px 8px; text-align: left; }
    th { background: #f1f5f9; font-weight: 600; }
    td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
    .empty { text-align: center; color: #475569; padding: 16px; }
    .badge { display: inline-block; padding: 2px 6px; border-radius: 4px; font-size: 11px; font-weight: 600; background: #e2e8f0; }
    .badge-amount_mismatch { background: #fef3c7; color: #92400e; }
    .badge-missing_in_a, .badge-missing_in_b { background: #fee2e2; color: #991b1b; }
    .badge-duplicate_id { background: #ede9fe; color: #5b21b6; }
    @media print { body { padding: 0; } .hashes, .card { break-inside: avoid; } }
  </style>
</head>
<body>
  <header>
    <h1>${escapeHtml(title)}</h1>
    <div class="meta">Generated: ${escapeHtml(generatedAt)} &middot; Mode: Offline Client-Side Audit (0-byte network)</div>
  </header>

  <section class="hashes" aria-label="Input File Fingerprints">
    <div><strong>File A:</strong> ${escapeHtml(fileAName)} (${escapeHtml(summary.totalRowsA ?? 0)} rows) &mdash; <span class="mono">SHA-256: ${escapeHtml(hashA)}</span></div>
    <div><strong>File B:</strong> ${escapeHtml(fileBName)} (${escapeHtml(summary.totalRowsB ?? 0)} rows) &mdash; <span class="mono">SHA-256: ${escapeHtml(hashB)}</span></div>
  </section>

  <section class="grid" aria-label="Summary Metrics">
    <div class="card"><div class="label">Exact Matched</div><div class="val">${escapeHtml(summary.matchedCount ?? 0)}</div></div>
    <div class="card"><div class="label">Fuzzy Matched</div><div class="val">${escapeHtml(summary.fuzzyMatchedCount ?? 0)}</div></div>
    <div class="card"><div class="label">Amount Mismatch</div><div class="val">${escapeHtml(summary.mismatchCount ?? 0)}</div></div>
    <div class="card"><div class="label">Duplicates</div><div class="val">${escapeHtml(summary.duplicateCount ?? 0)}</div></div>
    <div class="card"><div class="label">Missing in A</div><div class="val">${escapeHtml(summary.missingInACount ?? 0)}</div></div>
    <div class="card"><div class="label">Missing in B</div><div class="val">${escapeHtml(summary.missingInBCount ?? 0)}</div></div>
    <div class="card"><div class="label">Total Volume A / B</div><div class="val">${
      summary.mixedCurrency
        ? 'Multi-currency (see breakdown)'
        : `${escapeHtml(formatNumber(summary.totalVolumeA, summaryDecimals))} / ${escapeHtml(formatNumber(summary.totalVolumeB, summaryDecimals))}`
    }</div></div>
    <div class="card"><div class="label">Net Variance (A - B)</div><div class="val">${
      summary.mixedCurrency
        ? 'Multi-currency (see breakdown)'
        : escapeHtml(formatNumber(summary.netVariance, summaryDecimals))
    }</div></div>
  </section>

  ${
    currencyRows
      ? `<h2>Currency Breakdown</h2>
  <table>
    <thead><tr><th>Currency</th><th class="num">Volume A</th><th class="num">Volume B</th><th class="num">Net Variance</th></tr></thead>
    <tbody>${currencyRows}</tbody>
  </table>`
      : ''
  }

  <h2>Exceptions (${escapeHtml(exceptions.length)}${exceptions.length > displayedExceptions.length ? `, showing first ${escapeHtml(displayedExceptions.length)}` : ''})</h2>
  <table>
    <thead>
      <tr>
        <th>Status</th>
        <th>Transaction ID</th>
        <th>Currency</th>
        <th class="num">Amount A</th>
        <th class="num">Amount B</th>
        <th class="num">Delta</th>
        <th>Notes</th>
      </tr>
    </thead>
    <tbody>${exceptionRows}</tbody>
  </table>
</body>
</html>`;
}
