/**
 * Vela Recon — Offline-First Payment Reconciliation Workbench Controller.
 * Zero external dependencies. 100% XSS-safe DOM rendering (textContent only, never innerHTML).
 */

import { parseCsv, detectColumns } from './lib/csvParser.js';
import { reconcile, RECON_STATUS, FREE_ROW_LIMIT } from './lib/reconEngine.js';
import {
  getAllPresets,
  getPresetById,
  saveCustomPreset,
  deleteCustomPreset,
} from './lib/presets.js';
import {
  sha256Hex,
  buildExceptionsCsv,
  buildAuditHtmlSummary,
} from './lib/exportReport.js';
import {
  getLicenseState,
  verifyAndActivateLicense,
  clearLicense,
  getCheckoutUrl,
} from './lib/license.js';

const MAX_DISPLAY_ROWS = 500;
const MAPPING_FIELDS = ['id', 'amount', 'date', 'currency', 'status'];

// ---------------------------------------------------------------------------
// DOM Helpers (100% XSS-safe — never innerHTML)
// ---------------------------------------------------------------------------

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, val] of Object.entries(props)) {
    if (val === null || val === undefined) continue;
    if (key === 'className') {
      node.className = val;
    } else if (key === 'textContent') {
      node.textContent = String(val);
    } else if (key === 'dataset' && typeof val === 'object') {
      for (const [dk, dv] of Object.entries(val)) {
        node.dataset[dk] = String(dv);
      }
    } else if (key.startsWith('on') && typeof val === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), val);
    } else {
      node.setAttribute(key, String(val));
    }
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

function makeAlert(text, variant = 'info') {
  return el('div', { className: `alert alert-${variant}`, textContent: text });
}

function makeStatusBadge(status) {
  switch (status) {
    case RECON_STATUS.EXACT_MATCH:
      return el('span', { className: 'badge badge-exact', textContent: 'EXACT MATCH' });
    case RECON_STATUS.FUZZY_MATCH:
      return el('span', { className: 'badge badge-fuzzy', textContent: 'FUZZY MATCH' });
    case RECON_STATUS.AMOUNT_MISMATCH:
      return el('span', { className: 'badge badge-mismatch', textContent: 'AMOUNT MISMATCH' });
    case RECON_STATUS.MISSING_IN_B:
      return el('span', { className: 'badge badge-missing', textContent: 'MISSING IN B' });
    case RECON_STATUS.MISSING_IN_A:
      return el('span', { className: 'badge badge-missing', textContent: 'MISSING IN A' });
    case RECON_STATUS.DUPLICATE_ID:
      return el('span', { className: 'badge badge-duplicate', textContent: 'DUPLICATE ID' });
    default:
      return el('span', { className: 'badge badge-free', textContent: status || 'UNKNOWN' });
  }
}

function makeEmptyRow(colSpan, message) {
  return el('tr', {}, [
    el('td', {
      colspan: String(colSpan),
      className: 'muted',
      textContent: message,
    }),
  ]);
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = el('a', { href: url, download: filename });
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function formatMoney(val, decimals = 2) {
  if (val === null || val === undefined || Number.isNaN(val)) return '—';
  const dec =
    typeof decimals === 'number' && Number.isInteger(decimals) && decimals >= 0
      ? decimals
      : 2;
  return Number(val).toFixed(dec);
}

function describeDelimiter(delim) {
  if (delim === '\t') return 'TAB';
  if (delim === ',') return 'COMMA';
  if (delim === ';') return 'SEMICOLON';
  if (delim === '|') return 'PIPE';
  return String(delim || ',');
}

// ---------------------------------------------------------------------------
// Realistic 1-Click Sample CSV Fixtures
// ---------------------------------------------------------------------------

const SAMPLE_BANK_CSV = [
  'Reference,Amount,Posting Date,Currency,Type,Fee',
  'TXN-1001,150.00,2026-12-20T09:10:00Z,USD,settled,0.00',
  'TXN-1002,"$1,240.50",2026-12-20T09:25:00Z,USD,settled,0.00',
  'TXN-1003,89.99,2026-12-20T09:40:00Z,USD,settled,0.00',
  'TXN-1004,-35.00,2026-12-20T09:55:00Z,USD,refund,0.00',
  'TXN-1005,245.00,2026-12-20T10:15:00Z,USD,settled,5.00',
  'TXN-1006,89.00,2026-12-20T10:30:00Z,USD,settled,0.00',
  'BANK-8841,119.55,2026-12-20T12:15:00Z,USD,settled,0.45',
  'TXN-1008,64.00,2026-12-20T13:00:00Z,USD,settled,0.00',
  'TXN-1008,64.00,2026-12-20T13:00:05Z,USD,settled,0.00',
].join('\n');

const SAMPLE_MERCHANT_CSV = [
  'Transaction ID,Amount,Created At,Currency,Status',
  'TXN-1001,150.00,2026-12-20T09:09:45Z,USD,paid',
  'TXN-1002,1240.50,2026-12-20T09:24:50Z,USD,paid',
  'TXN-1003,89.99,2026-12-20T09:39:30Z,USD,paid',
  'TXN-1004,-35.00,2026-12-20T09:54:10Z,USD,refunded',
  'TXN-1005,250.00,2026-12-20T10:14:20Z,USD,paid',
  'TXN-1007,42.00,2026-12-20T11:05:00Z,USD,paid',
  'ORD-8841,120.00,2026-12-20T10:00:00Z,USD,paid',
  'TXN-1008,64.00,2026-12-20T12:59:50Z,USD,paid',
].join('\n');

// ---------------------------------------------------------------------------
// Application State
// ---------------------------------------------------------------------------

const state = {
  license: { isPro: false, licenseKey: null, verifiedAt: null, status: 'free' },
  isSamplePreview: false,
  sourceA: createEmptySource('File A'),
  sourceB: createEmptySource('File B'),
  presets: [],
  activePresetId: 'generic-bank-vs-merchant',
  activePresetMeta: { localeA: 'auto', dateFormatA: 'auto', localeB: 'auto', dateFormatB: 'auto' },
  lastResult: null,
  activeFilter: 'all_exceptions',
  searchQuery: '',
  currentPage: 0,
};

function createEmptySource(defaultName) {
  return {
    name: defaultName,
    loaded: false,
    headers: [],
    rows: [],
    delimiter: ',',
    sha256: null,
    detected: {},
    mapping: { id: '', amount: '', date: '', currency: '', status: '' },
    extraMapping: { fee: null, net: null, debit: null, credit: null },
  };
}

// ---------------------------------------------------------------------------
// UI References
// ---------------------------------------------------------------------------

const loadSampleBtn = document.getElementById('load-sample-btn');
const licenseStatusBadge = document.getElementById('license-status-badge');
const openLicenseModalBtn = document.getElementById('open-license-modal-btn');
const closeLicenseModalBtn = document.getElementById('close-license-modal-btn');
const licenseModal = document.getElementById('license-modal');
const licenseKeyInput = document.getElementById('license-key-input');
const activateLicenseBtn = document.getElementById('activate-license-btn');
const deactivateLicenseBtn = document.getElementById('deactivate-license-btn');
const licenseModalFeedback = document.getElementById('license-modal-feedback');

const dropzoneA = document.getElementById('dropzone-a');
const dropzoneB = document.getElementById('dropzone-b');
const fileInputA = document.getElementById('file-input-a');
const fileInputB = document.getElementById('file-input-b');
const togglePasteABtn = document.getElementById('toggle-paste-a-btn');
const togglePasteBBtn = document.getElementById('toggle-paste-b-btn');
const pasteWrapA = document.getElementById('paste-wrap-a');
const pasteWrapB = document.getElementById('paste-wrap-b');
const pasteInputA = document.getElementById('paste-input-a');
const pasteInputB = document.getElementById('paste-input-b');
const applyPasteABtn = document.getElementById('apply-paste-a-btn');
const applyPasteBBtn = document.getElementById('apply-paste-b-btn');
const clearABtn = document.getElementById('clear-a-btn');
const clearBBtn = document.getElementById('clear-b-btn');

const metaAName = document.getElementById('meta-a-name');
const metaAStats = document.getElementById('meta-a-stats');
const metaAHash = document.getElementById('meta-a-hash');
const metaBName = document.getElementById('meta-b-name');
const metaBStats = document.getElementById('meta-b-stats');
const metaBHash = document.getElementById('meta-b-hash');

const presetSelect = document.getElementById('preset-select');
const customPresetNameInput = document.getElementById('custom-preset-name');
const savePresetBtn = document.getElementById('save-preset-btn');
const deletePresetBtn = document.getElementById('delete-preset-btn');
const mappingAHint = document.getElementById('mapping-a-hint');
const mappingBHint = document.getElementById('mapping-b-hint');

const mapSelectsA = {
  id: document.getElementById('map-a-id'),
  amount: document.getElementById('map-a-amount'),
  date: document.getElementById('map-a-date'),
  currency: document.getElementById('map-a-currency'),
  status: document.getElementById('map-a-status'),
};

const mapSelectsB = {
  id: document.getElementById('map-b-id'),
  amount: document.getElementById('map-b-amount'),
  date: document.getElementById('map-b-date'),
  currency: document.getElementById('map-b-currency'),
  status: document.getElementById('map-b-status'),
};

const fuzzyMatchToggle = document.getElementById('fuzzy-match-toggle');
const amountToleranceInput = document.getElementById('amount-tolerance-input');
const timeWindowInput = document.getElementById('time-window-input');
const normalizeRefundToggle = document.getElementById('normalize-refund-toggle');
const runReconBtn = document.getElementById('run-recon-btn');
const reconAlerts = document.getElementById('recon-alerts');

const kpiRows = document.getElementById('kpi-rows');
const kpiRowsSub = document.getElementById('kpi-rows-sub');
const kpiExact = document.getElementById('kpi-exact');
const kpiFuzzy = document.getElementById('kpi-fuzzy');
const kpiMismatch = document.getElementById('kpi-mismatch');
const kpiMissing = document.getElementById('kpi-missing');
const kpiDuplicates = document.getElementById('kpi-duplicates');
const kpiVariance = document.getElementById('kpi-variance');
const kpiVarianceSub = document.getElementById('kpi-variance-sub');

const exportCsvBtn = document.getElementById('export-csv-btn');
const exportAuditBtn = document.getElementById('export-audit-btn');
const exportCsvBadge = document.getElementById('export-csv-badge');
const exportAuditBadge = document.getElementById('export-audit-badge');
const exportProBanner = document.getElementById('export-pro-banner');
const currencyBreakdownEl = document.getElementById('currency-breakdown');

const filterButtons = [...document.querySelectorAll('.filter-btn')];
const tableSearchInput = document.getElementById('table-search-input');
const tableSliceNotice = document.getElementById('table-slice-notice');
const sliceNoticeText = document.getElementById('slice-notice-text');
const pagePrevBtn = document.getElementById('page-prev-btn');
const pageNextBtn = document.getElementById('page-next-btn');
const resultsTableBody = document.getElementById('results-table-body');

// ---------------------------------------------------------------------------
// License Modal & Pro State
// ---------------------------------------------------------------------------

function openLicenseModal() {
  licenseModal.classList.remove('hidden');
  licenseKeyInput.focus();
}

function closeLicenseModal() {
  licenseModal.classList.add('hidden');
}

function updateLicenseUI() {
  const { isPro, status, licenseKey } = state.license;

  if (isPro) {
    licenseStatusBadge.className = 'badge badge-pro';
    licenseStatusBadge.textContent = status === 'offline_grace' ? 'Pro (Offline Grace)' : 'Pro Active';
    deactivateLicenseBtn.classList.remove('hidden');
    if (licenseKey && !licenseKeyInput.value) {
      licenseKeyInput.value = licenseKey;
    }
  } else {
    licenseStatusBadge.className = 'badge badge-free';
    licenseStatusBadge.textContent = 'Free';
    deactivateLicenseBtn.classList.add('hidden');
  }

  exportProBanner.classList.toggle('hidden', isPro);
  exportCsvBadge.classList.toggle('hidden', isPro);
  exportAuditBadge.classList.toggle('hidden', isPro);

  savePresetBtn.textContent = isPro ? 'Save Preset' : 'Save Preset (Pro)';
  updatePresetDeleteButton();
}

function renderLicenseFeedback(status, errorMessage = '') {
  licenseModalFeedback.replaceChildren();
  if (status === 'active') {
    licenseModalFeedback.appendChild(
      makeAlert('Pro license active! Unlimited rows, Fuzzy Match, custom presets, and Audit Exports are unlocked.', 'success'),
    );
  } else if (status === 'offline_grace') {
    licenseModalFeedback.appendChild(
      makeAlert('Offline grace mode active: Pro features remain unlocked while api.polar.sh is unreachable.', 'warn'),
    );
  } else if (status === 'misconfigured') {
    licenseModalFeedback.appendChild(
      makeAlert(errorMessage || 'Polar.sh benefit ID is not configured yet. Set VELA_RECON_BENEFIT_ID before activating licenses.', 'error'),
    );
  } else if (status === 'invalid') {
    licenseModalFeedback.appendChild(
      makeAlert('License key is invalid, revoked, or expired. Check your Polar.sh receipt and try again.', 'error'),
    );
  } else if (status === 'network_error') {
    licenseModalFeedback.appendChild(
      makeAlert('Could not reach api.polar.sh. Connect once to verify your license key.', 'warn'),
    );
  }
}

// ---------------------------------------------------------------------------
// Presets & Column Mapping
// ---------------------------------------------------------------------------

function matchHeader(headers, targetName) {
  if (!targetName || !Array.isArray(headers) || headers.length === 0) return '';
  if (headers.includes(targetName)) return targetName;
  const lower = String(targetName).trim().toLowerCase();
  const found = headers.find((h) => String(h).trim().toLowerCase() === lower);
  return found || '';
}

function populateMappingDropdowns(side) {
  const source = side === 'A' ? state.sourceA : state.sourceB;
  const selects = side === 'A' ? mapSelectsA : mapSelectsB;
  const hintEl = side === 'A' ? mappingAHint : mappingBHint;

  for (const field of MAPPING_FIELDS) {
    const select = selects[field];
    select.replaceChildren();

    const emptyOpt = el('option', { value: '', textContent: '— Unmapped —' });
    select.appendChild(emptyOpt);

    for (const header of source.headers) {
      select.appendChild(el('option', { value: header, textContent: header }));
    }

    select.value = source.mapping[field] || '';
  }

  if (!source.loaded) {
    hintEl.textContent = 'Load CSV to auto-detect';
  } else {
    const detectedCount = MAPPING_FIELDS.filter((f) => Boolean(source.mapping[f])).length;
    hintEl.textContent = `${detectedCount}/5 columns mapped`;
  }
}

function applyPresetToLoadedSources(presetId) {
  const preset = getPresetById(presetId, state.presets.filter((p) => !p.builtIn));
  if (!preset) return;

  state.activePresetId = preset.id;
  state.activePresetMeta = {
    localeA: preset.sourceA?.locale || 'auto',
    dateFormatA: preset.sourceA?.dateFormat || 'auto',
    localeB: preset.sourceB?.locale || 'auto',
    dateFormatB: preset.sourceB?.dateFormat || 'auto',
  };

  for (const [side, srcKey] of [['A', 'sourceA'], ['B', 'sourceB']]) {
    const source = side === 'A' ? state.sourceA : state.sourceB;
    const presetMap = preset[srcKey]?.mapping || {};
    if (!source.loaded) continue;

    for (const field of MAPPING_FIELDS) {
      const matched = matchHeader(source.headers, presetMap[field]);
      if (matched) {
        source.mapping[field] = matched;
      } else if (source.detected[field]) {
        source.mapping[field] = source.detected[field];
      }
    }

    for (const extra of ['fee', 'net', 'debit', 'credit']) {
      const matched = matchHeader(source.headers, presetMap[extra]);
      source.extraMapping[extra] = matched || source.detected[extra] || null;
    }

    populateMappingDropdowns(side);
  }
}

async function refreshPresetSelect(selectedId = null) {
  state.presets = await getAllPresets();
  presetSelect.replaceChildren();

  for (const preset of state.presets) {
    const label = preset.builtIn ? preset.name : `${preset.name} (Custom)`;
    presetSelect.appendChild(el('option', { value: preset.id, textContent: label }));
  }

  const targetId =
    selectedId && state.presets.some((p) => p.id === selectedId)
      ? selectedId
      : state.presets[0]?.id || '';
  if (targetId) {
    presetSelect.value = targetId;
    state.activePresetId = targetId;
  }
  updatePresetDeleteButton();
}

function updatePresetDeleteButton() {
  const current = state.presets.find((p) => p.id === presetSelect.value);
  const showDelete = Boolean(current && !current.builtIn);
  deletePresetBtn.classList.toggle('hidden', !showDelete);
}

// ---------------------------------------------------------------------------
// CSV Ingestion (File.text(), Drag-Drop, Paste, Web Crypto SHA-256)
// ---------------------------------------------------------------------------

async function loadCsvSource(side, csvText, displayName) {
  const parsed = parseCsv(csvText);
  const detected = detectColumns(parsed.headers);
  let hashHex = 'Unavailable (Web Crypto requires secure context)';
  try {
    hashHex = await sha256Hex(csvText);
  } catch {
    // Fallback if non-secure context lacks crypto.subtle
  }

  const target = side === 'A' ? state.sourceA : state.sourceB;
  target.name = displayName;
  target.loaded = true;
  target.headers = parsed.headers;
  target.rows = parsed.rows;
  target.delimiter = parsed.delimiter;
  target.sha256 = hashHex;
  target.detected = detected;

  for (const field of MAPPING_FIELDS) {
    target.mapping[field] = detected[field] || '';
  }
  for (const extra of ['fee', 'net', 'debit', 'credit']) {
    target.extraMapping[extra] = detected[extra] || null;
  }

  // Re-apply active preset if its columns exist in the loaded CSV
  const activePreset = getPresetById(
    state.activePresetId,
    state.presets.filter((p) => !p.builtIn),
  );
  if (activePreset) {
    const presetMap = (side === 'A' ? activePreset.sourceA : activePreset.sourceB)?.mapping || {};
    for (const field of MAPPING_FIELDS) {
      const matched = matchHeader(target.headers, presetMap[field]);
      if (matched) target.mapping[field] = matched;
    }
    for (const extra of ['fee', 'net', 'debit', 'credit']) {
      const matched = matchHeader(target.headers, presetMap[extra]);
      if (matched) target.extraMapping[extra] = matched;
    }
  }

  populateMappingDropdowns(side);
  renderSourceMeta(side);
  updateRunButtonState();
}

function renderSourceMeta(side) {
  const source = side === 'A' ? state.sourceA : state.sourceB;
  const nameEl = side === 'A' ? metaAName : metaBName;
  const statsEl = side === 'A' ? metaAStats : metaBStats;
  const hashEl = side === 'A' ? metaAHash : metaBHash;

  if (!source.loaded) {
    nameEl.textContent = 'No file loaded';
    statsEl.textContent = '0 rows';
    hashEl.textContent = 'SHA-256: —';
    return;
  }

  nameEl.textContent = source.name;
  statsEl.textContent = `${source.rows.length.toLocaleString()} rows · ${describeDelimiter(source.delimiter)} · ${source.headers.length} cols`;
  hashEl.textContent = `SHA-256: ${source.sha256}`;
}

function clearSource(side) {
  state.isSamplePreview = false;
  if (side === 'A') {
    state.sourceA = createEmptySource('File A');
    fileInputA.value = '';
    pasteInputA.value = '';
  } else {
    state.sourceB = createEmptySource('File B');
    fileInputB.value = '';
    pasteInputB.value = '';
  }
  populateMappingDropdowns(side);
  renderSourceMeta(side);
  updateRunButtonState();
}

function updateRunButtonState() {
  runReconBtn.disabled = !(state.sourceA.loaded && state.sourceB.loaded);
}

async function handleFileSelection(side, file) {
  if (!file) return;
  state.isSamplePreview = false;
  try {
    const text = await file.text();
    await loadCsvSource(side, text, file.name);
    if (state.sourceA.loaded && state.sourceB.loaded) {
      runReconciliation();
    }
  } catch (err) {
    reconAlerts.replaceChildren(
      makeAlert(`Failed to read or parse "${file.name}": ${err?.message || 'Unexpected error'}`, 'error'),
    );
  }
}

function bindDropzone(dropzoneEl, fileInputEl, side) {
  dropzoneEl.addEventListener('click', (e) => {
    if (e.target.closest('label')) return;
    fileInputEl.click();
  });

  dropzoneEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInputEl.click();
    }
  });

  dropzoneEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzoneEl.classList.add('drag-over');
  });

  dropzoneEl.addEventListener('dragleave', () => {
    dropzoneEl.classList.remove('drag-over');
  });

  dropzoneEl.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzoneEl.classList.remove('drag-over');
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      handleFileSelection(side, file);
    }
  });

  fileInputEl.addEventListener('change', async () => {
    const file = fileInputEl.files?.[0];
    if (!file) return;
    try {
      await handleFileSelection(side, file);
    } finally {
      fileInputEl.value = '';
    }
  });
}

// ---------------------------------------------------------------------------
// Reconciliation Execution & Rendering
// ---------------------------------------------------------------------------

function readMappingFromSelects(side) {
  const source = side === 'A' ? state.sourceA : state.sourceB;
  const selects = side === 'A' ? mapSelectsA : mapSelectsB;
  const mapping = { ...source.extraMapping };
  for (const field of MAPPING_FIELDS) {
    mapping[field] = selects[field].value || null;
  }
  return mapping;
}

function runReconciliation() {
  if (!state.sourceA.loaded || !state.sourceB.loaded) return;

  reconAlerts.replaceChildren();

  const wantsFuzzy = fuzzyMatchToggle.checked;
  const effectivePro = Boolean(state.license.isPro || state.isSamplePreview);

  if (wantsFuzzy && !effectivePro) {
    reconAlerts.appendChild(
      makeAlert('Fuzzy Matching is a Pro feature. Running Exact Match on your CSVs — upgrade to Pro to enable ± Amount & Time Window matching.', 'warn'),
    );
  }

  const parsedTol = Number(amountToleranceInput.value);
  const amountTolerance = Number.isFinite(parsedTol) && parsedTol >= 0 ? parsedTol : 0.5;
  const parsedWindow = Number(timeWindowInput.value);
  const timeWindowHours = Number.isFinite(parsedWindow) && parsedWindow >= 0 ? parsedWindow : 24;

  const mappingA = readMappingFromSelects('A');
  const mappingB = readMappingFromSelects('B');

  const result = reconcile(state.sourceA.rows, state.sourceB.rows, {
    isPro: effectivePro,
    mappingA,
    mappingB,
    localeA: state.activePresetMeta.localeA,
    dateFormatA: state.activePresetMeta.dateFormatA,
    localeB: state.activePresetMeta.localeB,
    dateFormatB: state.activePresetMeta.dateFormatB,
    normalizeRefundSign: normalizeRefundToggle.checked,
    fuzzyMatch: wantsFuzzy,
    amountTolerance,
    timeWindowHours,
  });

  state.lastResult = result;
  state.currentPage = 0;

  if (state.isSamplePreview && !state.license.isPro) {
    reconAlerts.appendChild(
      makeAlert('Sample Demo Loaded: Showing Exact Matches, 1 Amount Mismatch, Missing Rows, 1 Pro Fuzzy Match (preview), and 1 Duplicate ID.', 'info'),
    );
  }

  if (result.truncatedAtFreeLimit) {
    reconAlerts.appendChild(
      makeAlert(
        `Free tier limit reached: Reconciled first ${FREE_ROW_LIMIT} rows per file (File A had ${result.summary.originalRowsA.toLocaleString()} rows; File B had ${result.summary.originalRowsB.toLocaleString()} rows). Upgrade to Pro for unlimited CSV rows.`,
        'warn',
      ),
    );
  }

  renderKpis(result.summary);
  renderCurrencyBreakdown(result.summary.currencyBreakdown);
  updateFilterCounts(result);
  renderResultsTable();

  exportCsvBtn.disabled = false;
  exportAuditBtn.disabled = false;
}

function renderKpis(summary) {
  kpiRows.textContent = `${summary.totalRowsA.toLocaleString()} / ${summary.totalRowsB.toLocaleString()}`;
  kpiRowsSub.textContent =
    summary.originalRowsA > summary.totalRowsA || summary.originalRowsB > summary.totalRowsB
      ? `Of ${summary.originalRowsA.toLocaleString()} / ${summary.originalRowsB.toLocaleString()} total`
      : '100% processed locally';

  kpiExact.textContent = summary.matchedCount.toLocaleString();
  kpiFuzzy.textContent = summary.fuzzyMatchedCount.toLocaleString();
  kpiMismatch.textContent = summary.mismatchCount.toLocaleString();
  kpiMissing.textContent = `${summary.missingInACount.toLocaleString()} / ${summary.missingInBCount.toLocaleString()}`;
  kpiDuplicates.textContent = summary.duplicateCount.toLocaleString();
  if (summary.mixedCurrency) {
    kpiVariance.textContent = 'Multi-currency (see breakdown)';
    kpiVarianceSub.textContent = 'Mixed currencies — totals separated below';
  } else {
    const dec = summary.decimals ?? 2;
    kpiVariance.textContent = formatMoney(summary.netVariance, dec);
    kpiVarianceSub.textContent = `Vol A: ${formatMoney(summary.totalVolumeA, dec)} · Vol B: ${formatMoney(summary.totalVolumeB, dec)}`;
  }
}

function renderCurrencyBreakdown(breakdown) {
  currencyBreakdownEl.replaceChildren();
  const entries = Object.entries(breakdown || {});
  if (entries.length === 0) {
    currencyBreakdownEl.classList.add('hidden');
    return;
  }

  currencyBreakdownEl.classList.remove('hidden');
  for (const [code, data] of entries) {
    const dec = data.decimals ?? 2;
    const chip = el('div', { className: 'currency-chip' }, [
      el('strong', { textContent: code }),
      el('span', {
        textContent: `A: ${formatMoney(data.volumeA, dec)} | B: ${formatMoney(data.volumeB, dec)} | Δ: ${formatMoney(data.netVariance, dec)}`,
      }),
    ]);
    currencyBreakdownEl.appendChild(chip);
  }
}

function updateFilterCounts(result) {
  const s = result.summary;
  const counts = {
    all_exceptions: s.exceptionCount,
    amount_mismatch: s.mismatchCount,
    missing_in_b: s.missingInBCount,
    missing_in_a: s.missingInACount,
    duplicate_id: s.duplicateCount,
    fuzzy_match: s.fuzzyMatchedCount,
    exact_match: s.matchedCount,
  };

  for (const [key, val] of Object.entries(counts)) {
    const countEl = document.getElementById(`count-${key}`);
    if (countEl) {
      countEl.textContent = val.toLocaleString();
    }
  }
}

function getFilteredRecords() {
  if (!state.lastResult) return [];

  let list;
  if (state.activeFilter === 'all_exceptions') {
    list = state.lastResult.exceptions;
  } else {
    list = state.lastResult.records.filter((r) => r.status === state.activeFilter);
  }

  const q = state.searchQuery.trim().toLowerCase();
  if (!q) return list;

  return list.filter((rec) => {
    const idStr = String(rec.id || '').toLowerCase();
    const idAStr = String(rec.idA || '').toLowerCase();
    const idBStr = String(rec.idB || '').toLowerCase();
    const ccyStr = String(rec.currency || '').toLowerCase();
    const hintStr = String(rec.hint || '').toLowerCase();
    return (
      idStr.includes(q) ||
      idAStr.includes(q) ||
      idBStr.includes(q) ||
      ccyStr.includes(q) ||
      hintStr.includes(q)
    );
  });
}

function renderResultsTable() {
  resultsTableBody.replaceChildren();

  if (!state.lastResult) {
    tableSliceNotice.classList.add('hidden');
    resultsTableBody.appendChild(
      makeEmptyRow(9, 'Load File A and File B above, or click "Load Sample CSVs" to inspect reconciliation results.'),
    );
    return;
  }

  const filtered = getFilteredRecords();
  const totalCount = filtered.length;

  if (totalCount === 0) {
    tableSliceNotice.classList.add('hidden');
    resultsTableBody.appendChild(
      makeEmptyRow(9, 'No records match the current filter.'),
    );
    return;
  }

  const totalPages = Math.max(1, Math.ceil(totalCount / MAX_DISPLAY_ROWS));
  if (state.currentPage >= totalPages) {
    state.currentPage = totalPages - 1;
  }

  const startIdx = state.currentPage * MAX_DISPLAY_ROWS;
  const endIdx = Math.min(totalCount, startIdx + MAX_DISPLAY_ROWS);
  const pageRecords = filtered.slice(startIdx, endIdx);

  if (totalCount > MAX_DISPLAY_ROWS) {
    tableSliceNotice.classList.remove('hidden');
    sliceNoticeText.textContent = `Showing rows ${(startIdx + 1).toLocaleString()}–${endIdx.toLocaleString()} of ${totalCount.toLocaleString()} matching records (capped at ${MAX_DISPLAY_ROWS} displayed rows per view to keep DOM fast).`;
    pagePrevBtn.disabled = state.currentPage === 0;
    pageNextBtn.disabled = state.currentPage >= totalPages - 1;
  } else {
    tableSliceNotice.classList.add('hidden');
  }

  const fragment = document.createDocumentFragment();
  for (const rec of pageRecords) {
    const displayId =
      rec.status === RECON_STATUS.FUZZY_MATCH && rec.idA && rec.idB && rec.idA !== rec.idB
        ? `${rec.idA} ↔ ${rec.idB}`
        : rec.id || '—';

    const dec = rec.decimals ?? 2;
    const decA = rec.rowA?.decimals ?? dec;
    const decB = rec.rowB?.decimals ?? dec;
    const tr = el('tr', {}, [
      el('td', {}, [makeStatusBadge(rec.status)]),
      el('td', { className: 'cell-mono', textContent: displayId }),
      el('td', { textContent: rec.currency || '—' }),
      el('td', { className: 'num', textContent: formatMoney(rec.amountA, decA) }),
      el('td', { className: 'num', textContent: formatMoney(rec.amountB, decB) }),
      el('td', { className: 'num', textContent: formatMoney(rec.deltaAmount, dec) }),
      el('td', { className: 'cell-mono', textContent: rec.rowA?.rawDate || '—' }),
      el('td', { className: 'cell-mono', textContent: rec.rowB?.rawDate || '—' }),
      el('td', { className: 'muted', textContent: rec.hint || '—' }),
    ]);
    fragment.appendChild(tr);
  }
  resultsTableBody.appendChild(fragment);
}

// ---------------------------------------------------------------------------
// Event Wiring
// ---------------------------------------------------------------------------

bindDropzone(dropzoneA, fileInputA, 'A');
bindDropzone(dropzoneB, fileInputB, 'B');

togglePasteABtn.addEventListener('click', () => {
  pasteWrapA.classList.toggle('hidden');
});

togglePasteBBtn.addEventListener('click', () => {
  pasteWrapB.classList.toggle('hidden');
});

applyPasteABtn.addEventListener('click', async () => {
  const text = pasteInputA.value;
  if (!text.trim()) return;
  state.isSamplePreview = false;
  try {
    await loadCsvSource('A', text, 'Pasted CSV A');
    if (state.sourceA.loaded && state.sourceB.loaded) {
      runReconciliation();
    }
  } catch (err) {
    reconAlerts.replaceChildren(
      makeAlert(`Failed to parse pasted CSV A: ${err?.message || 'Unexpected error'}`, 'error'),
    );
  }
});

applyPasteBBtn.addEventListener('click', async () => {
  const text = pasteInputB.value;
  if (!text.trim()) return;
  state.isSamplePreview = false;
  try {
    await loadCsvSource('B', text, 'Pasted CSV B');
    if (state.sourceA.loaded && state.sourceB.loaded) {
      runReconciliation();
    }
  } catch (err) {
    reconAlerts.replaceChildren(
      makeAlert(`Failed to parse pasted CSV B: ${err?.message || 'Unexpected error'}`, 'error'),
    );
  }
});

clearABtn.addEventListener('click', () => clearSource('A'));
clearBBtn.addEventListener('click', () => clearSource('B'));

loadSampleBtn.addEventListener('click', async () => {
  state.isSamplePreview = true;
  try {
    await loadCsvSource('A', SAMPLE_BANK_CSV, 'sample-bank-settlement.csv');
    await loadCsvSource('B', SAMPLE_MERCHANT_CSV, 'sample-merchant-gateway.csv');
    presetSelect.value = 'generic-bank-vs-merchant';
    applyPresetToLoadedSources('generic-bank-vs-merchant');
    fuzzyMatchToggle.checked = true;
    amountToleranceInput.value = '0.50';
    timeWindowInput.value = '24';
    runReconciliation();
  } catch (err) {
    reconAlerts.replaceChildren(
      makeAlert(`Failed to load sample CSVs: ${err?.message || 'Unexpected error'}`, 'error'),
    );
  }
});

presetSelect.addEventListener('change', () => {
  applyPresetToLoadedSources(presetSelect.value);
  updatePresetDeleteButton();
  if (state.sourceA.loaded && state.sourceB.loaded) {
    runReconciliation();
  }
});

savePresetBtn.addEventListener('click', async () => {
  if (!state.license.isPro) {
    openLicenseModal();
    return;
  }
  const name = customPresetNameInput.value.trim();
  if (!name) {
    reconAlerts.replaceChildren(makeAlert('Enter a name for your custom preset before saving.', 'warn'));
    customPresetNameInput.focus();
    return;
  }

  try {
    const saved = await saveCustomPreset(
      {
        name,
        sourceA: {
          label: 'File A',
          mapping: readMappingFromSelects('A'),
          locale: 'auto',
          dateFormat: 'auto',
        },
        sourceB: {
          label: 'File B',
          mapping: readMappingFromSelects('B'),
          locale: 'auto',
          dateFormat: 'auto',
        },
      },
      { isPro: state.license.isPro },
    );

    customPresetNameInput.value = '';
    await refreshPresetSelect(saved.id);
    reconAlerts.replaceChildren(makeAlert(`Saved custom preset "${saved.name}" locally.`, 'success'));
  } catch (err) {
    reconAlerts.replaceChildren(
      makeAlert(`Failed to save custom preset: ${err?.message || 'Unexpected error'}`, 'error'),
    );
  }
});

deletePresetBtn.addEventListener('click', async () => {
  if (!state.license.isPro) {
    openLicenseModal();
    return;
  }
  const currentId = presetSelect.value;
  try {
    await deleteCustomPreset(currentId, { isPro: state.license.isPro });
    await refreshPresetSelect('generic-bank-vs-merchant');
    applyPresetToLoadedSources(presetSelect.value);
    reconAlerts.replaceChildren(makeAlert('Deleted custom preset from localStorage.', 'info'));
  } catch (err) {
    reconAlerts.replaceChildren(
      makeAlert(`Failed to delete custom preset: ${err?.message || 'Unexpected error'}`, 'error'),
    );
  }
});

runReconBtn.addEventListener('click', runReconciliation);

for (const btn of filterButtons) {
  btn.addEventListener('click', () => {
    state.activeFilter = btn.dataset.filter;
    state.currentPage = 0;
    for (const other of filterButtons) {
      other.setAttribute('aria-pressed', String(other === btn));
    }
    renderResultsTable();
  });
}

tableSearchInput.addEventListener('input', () => {
  state.searchQuery = tableSearchInput.value;
  state.currentPage = 0;
  renderResultsTable();
});

pagePrevBtn.addEventListener('click', () => {
  if (state.currentPage > 0) {
    state.currentPage -= 1;
    renderResultsTable();
  }
});

pageNextBtn.addEventListener('click', () => {
  state.currentPage += 1;
  renderResultsTable();
});

exportCsvBtn.addEventListener('click', () => {
  if (!state.license.isPro) {
    openLicenseModal();
    return;
  }
  if (!state.lastResult) return;

  const csv = buildExceptionsCsv(state.lastResult, {
    includeFuzzy: fuzzyMatchToggle.checked,
  });
  downloadBlob(
    new Blob([csv], { type: 'text/csv;charset=utf-8' }),
    'vela-recon-exceptions.csv',
  );
});

exportAuditBtn.addEventListener('click', () => {
  if (!state.license.isPro) {
    openLicenseModal();
    return;
  }
  if (!state.lastResult) return;

  const html = buildAuditHtmlSummary(state.lastResult, {
    fileAName: state.sourceA.name,
    fileBName: state.sourceB.name,
    hashA: state.sourceA.sha256 || 'Unavailable',
    hashB: state.sourceB.sha256 || 'Unavailable',
  });

  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const previewUrl = URL.createObjectURL(blob);
  const win = window.open(previewUrl, '_blank', 'noopener');
  if (win) {
    setTimeout(() => URL.revokeObjectURL(previewUrl), 60_000);
  } else {
    URL.revokeObjectURL(previewUrl);
  }
  downloadBlob(blob, 'vela-recon-audit-report.html');
});

// License Modal & Checkout Links
openLicenseModalBtn.addEventListener('click', openLicenseModal);
closeLicenseModalBtn.addEventListener('click', closeLicenseModal);
licenseModal.addEventListener('click', (e) => {
  if (e.target === licenseModal) closeLicenseModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !licenseModal.classList.contains('hidden')) {
    closeLicenseModal();
  }
});

for (const trigger of document.querySelectorAll('[data-open-license]')) {
  trigger.addEventListener('click', openLicenseModal);
}

for (const link of document.querySelectorAll('[data-checkout-plan]')) {
  const plan = link.dataset.checkoutPlan;
  const configuredUrl = getCheckoutUrl(plan);
  if (configuredUrl && !configuredUrl.startsWith('REPLACE_WITH_')) {
    link.setAttribute('href', configuredUrl);
  }
  link.addEventListener('click', (e) => {
    const href = link.getAttribute('href') || '';
    if (href.startsWith('REPLACE_WITH_')) {
      e.preventDefault();
      licenseModalFeedback.replaceChildren(
        makeAlert('Checkout URL placeholder detected. Replace REPLACE_WITH_POLAR_MONTHLY_URL / REPLACE_WITH_POLAR_LIFETIME_URL with live Polar.sh checkout links before publishing.', 'info'),
      );
      if (licenseModal.classList.contains('hidden')) {
        openLicenseModal();
      }
    }
  });
}

activateLicenseBtn.addEventListener('click', async () => {
  const key = licenseKeyInput.value.trim();
  activateLicenseBtn.disabled = true;
  activateLicenseBtn.textContent = 'Verifying...';
  licenseModalFeedback.replaceChildren();

  try {
    const nextState = await verifyAndActivateLicense(key);
    state.license = nextState;
    updateLicenseUI();
    renderLicenseFeedback(nextState.status, nextState.error);
    if (state.sourceA.loaded && state.sourceB.loaded) {
      runReconciliation();
    }
  } catch (err) {
    licenseModalFeedback.replaceChildren(
      makeAlert(`License verification error: ${err?.message || 'Unexpected error'}`, 'error'),
    );
  } finally {
    activateLicenseBtn.disabled = false;
    activateLicenseBtn.textContent = 'Activate License';
  }
});

deactivateLicenseBtn.addEventListener('click', async () => {
  try {
    state.license = await clearLicense();
    licenseKeyInput.value = '';
    updateLicenseUI();
    licenseModalFeedback.replaceChildren(
      makeAlert('Pro license cleared from localStorage. Returned to Free tier.', 'info'),
    );
    if (state.sourceA.loaded && state.sourceB.loaded) {
      runReconciliation();
    }
  } catch (err) {
    licenseModalFeedback.replaceChildren(
      makeAlert(`Failed to clear license: ${err?.message || 'Unexpected error'}`, 'error'),
    );
  }
});

// ---------------------------------------------------------------------------
// Service Worker Registration & Initialization
// ---------------------------------------------------------------------------

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {
      // Ignore SW registration failure on unsupported/file:// origins
    });
  });
}

async function init() {
  state.license = await getLicenseState();
  await refreshPresetSelect('generic-bank-vs-merchant');
  updateLicenseUI();
  populateMappingDropdowns('A');
  populateMappingDropdowns('B');
  renderSourceMeta('A');
  renderSourceMeta('B');
  renderResultsTable();
}

init();
