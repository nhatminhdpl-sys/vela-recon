/**
 * Offline Payment Reconciliation Engine for Vela Recon.
 * Zero-dependency ES module (Node 18+ & modern browsers).
 * Uses integer minor units for all monetary arithmetic to avoid IEEE-754 drift.
 */

import {
  detectColumns,
  getCurrencyDecimals,
  parseMoneyToMinorUnits,
  parseTimestamp,
} from './csvParser.js';

export const FREE_ROW_LIMIT = 500;

export const RECON_STATUS = Object.freeze({
  EXACT_MATCH: 'exact_match',
  FUZZY_MATCH: 'fuzzy_match',
  AMOUNT_MISMATCH: 'amount_mismatch',
  MISSING_IN_B: 'missing_in_b',
  MISSING_IN_A: 'missing_in_a',
  DUPLICATE_ID: 'duplicate_id',
});

const REFUND_STATUS_RE = /\b(?:refund|refunded|chargeback|reversal|reversed|void)\b|^debit$/i;

function normalizeId(rawId) {
  if (rawId === undefined || rawId === null) return '';
  return String(rawId).replace(/^'+/, '').trim().toLowerCase();
}

function inferMapping(rows, providedMapping) {
  const firstRow = rows[0];
  const detected =
    firstRow && typeof firstRow === 'object' && !Array.isArray(firstRow)
      ? detectColumns(Object.keys(firstRow))
      : {};
  return { ...detected, ...(providedMapping || {}) };
}

function normalizeRow(row, index, source, mapping, config, providedMapping = null) {
  const {
    locale = 'auto',
    dateFormat = 'auto',
    tzOffsetMinutes = 0,
    decimals = 2,
    normalizeRefundSign = false,
  } = config;

  const hasExplicit = (field) =>
    Boolean(providedMapping && Object.prototype.hasOwnProperty.call(providedMapping, field));

  const rawId = mapping.id
    ? row[mapping.id]
    : hasExplicit('id')
      ? ''
      : (row.id ?? row.transaction_id ?? '');
  const id = String(rawId ?? '').trim();
  const normalizedId = normalizeId(rawId);

  const rawCurrency = mapping.currency
    ? row[mapping.currency]
    : hasExplicit('currency')
      ? undefined
      : row.currency;
  const currency = rawCurrency ? String(rawCurrency).trim().toUpperCase() : '';
  const effectiveDecimals =
    typeof config.decimalsOverride === 'number'
      ? config.decimalsOverride
      : getCurrencyDecimals(currency, decimals);

  const rawStatus = mapping.status
    ? row[mapping.status]
    : hasExplicit('status')
      ? undefined
      : row.status;
  const status = rawStatus ? String(rawStatus).trim() : '';

  const parseOpts = { locale, decimals: effectiveDecimals, currency };

  let amountMinor = null;
  if (mapping.amount && row[mapping.amount] !== undefined && String(row[mapping.amount]).trim() !== '') {
    amountMinor = parseMoneyToMinorUnits(row[mapping.amount], parseOpts);
  } else if (mapping.credit || mapping.debit) {
    const creditVal = mapping.credit ? parseMoneyToMinorUnits(row[mapping.credit], parseOpts) : 0;
    const debitVal = mapping.debit ? parseMoneyToMinorUnits(row[mapping.debit], parseOpts) : 0;
    if (creditVal !== null || debitVal !== null) {
      amountMinor = (creditVal ?? 0) - (debitVal ?? 0);
    }
  } else if (!hasExplicit('amount') && row.amount !== undefined && String(row.amount).trim() !== '') {
    amountMinor = parseMoneyToMinorUnits(row.amount, parseOpts);
  }

  if (normalizeRefundSign && amountMinor !== null && amountMinor > 0 && REFUND_STATUS_RE.test(status)) {
    amountMinor = -amountMinor;
  }

  const rawFee = mapping.fee ? row[mapping.fee] : hasExplicit('fee') ? undefined : row.fee;
  const feeMinor =
    rawFee !== undefined && String(rawFee).trim() !== ''
      ? parseMoneyToMinorUnits(rawFee, parseOpts)
      : null;

  const rawNet = mapping.net ? row[mapping.net] : hasExplicit('net') ? undefined : row.net;
  const netMinor =
    rawNet !== undefined && String(rawNet).trim() !== ''
      ? parseMoneyToMinorUnits(rawNet, parseOpts)
      : null;

  const rawDate = mapping.date
    ? row[mapping.date]
    : hasExplicit('date')
      ? undefined
      : (row.date ?? row.timestamp);
  const timestampMs =
    rawDate !== undefined && String(rawDate).trim() !== ''
      ? parseTimestamp(rawDate, { dateFormat, tzOffsetMinutes })
      : null;

  return {
    source,
    rowIndex: index,
    id,
    normalizedId,
    amountMinor,
    feeMinor,
    netMinor,
    decimals: effectiveDecimals,
    currency,
    status,
    timestampMs,
    rawDate: rawDate !== undefined && rawDate !== null ? String(rawDate) : '',
    raw: row,
  };
}

function minorToMajor(minor, decimals = 2) {
  if (minor === null || minor === undefined) return null;
  return Number((minor / 10 ** decimals).toFixed(decimals));
}

function alignPairAmounts(a, b, fallbackDecimals = 2) {
  const decA = a.decimals ?? fallbackDecimals;
  const decB = b.decimals ?? fallbackDecimals;
  const pairDecimals = Math.max(decA, decB);
  const scaleA = 10 ** (pairDecimals - decA);
  const scaleB = 10 ** (pairDecimals - decB);
  const scaledA = a.amountMinor !== null ? a.amountMinor * scaleA : null;
  const scaledB = b.amountMinor !== null ? b.amountMinor * scaleB : null;
  return { decA, decB, pairDecimals, scaledA, scaledB };
}

function buildMismatchHint(a, b, fallbackDecimals = 2) {
  if (a.currency && b.currency && a.currency !== b.currency) {
    return `Currency mismatch (${a.currency} vs ${b.currency})`;
  }
  if (a.amountMinor === null || b.amountMinor === null) {
    return 'Missing or invalid numeric amount';
  }
  const { decA, decB, pairDecimals, scaledA, scaledB } = alignPairAmounts(a, b, fallbackDecimals);
  if (scaledA === -scaledB && scaledA !== 0) {
    return 'Sign/Refund convention differs';
  }
  const scaleA = 10 ** (pairDecimals - decA);
  const scaleB = 10 ** (pairDecimals - decB);
  if (
    (a.feeMinor !== null && (a.amountMinor - a.feeMinor) * scaleA === scaledB) ||
    (b.feeMinor !== null && (b.amountMinor - b.feeMinor) * scaleB === scaledA) ||
    (a.netMinor !== null && a.netMinor * scaleA === scaledB) ||
    (b.netMinor !== null && b.netMinor * scaleB === scaledA)
  ) {
    return 'Matches net after fee';
  }
  return '';
}

function lowerBoundAmount(bucket, minAmount) {
  let lo = 0;
  let hi = bucket.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (bucket[mid].amountMinor < minAmount) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBoundAmount(bucket, maxAmount) {
  let lo = 0;
  let hi = bucket.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (bucket[mid].amountMinor <= maxAmount) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lowerBoundTimestamp(bucket, start, end, targetMs) {
  let lo = start;
  let hi = end;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const ts = bucket[mid].timestampMs ?? Infinity;
    if (ts < targetMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Reconcile two sets of parsed CSV rows (A vs B).
 */
export function reconcile(rowsA = [], rowsB = [], options = {}) {
  const {
    isPro = false,
    mappingA: providedMappingA = null,
    mappingB: providedMappingB = null,
    localeA = 'auto',
    localeB = 'auto',
    dateFormatA = 'auto',
    dateFormatB = 'auto',
    tzOffsetMinutesA = 0,
    tzOffsetMinutesB = 0,
    decimals = 2,
    normalizeRefundSign = false,
    fuzzyMatch = false,
    amountTolerance = null,
    amountToleranceMinor = null,
    timeWindowHours = 24,
  } = options;

  const originalRowsA = Array.isArray(rowsA) ? rowsA.length : 0;
  const originalRowsB = Array.isArray(rowsB) ? rowsB.length : 0;

  const slicedA = isPro ? rowsA : rowsA.slice(0, FREE_ROW_LIMIT);
  const slicedB = isPro ? rowsB : rowsB.slice(0, FREE_ROW_LIMIT);
  const truncatedAtFreeLimit =
    !isPro && (originalRowsA > FREE_ROW_LIMIT || originalRowsB > FREE_ROW_LIMIT);

  const mappingA = inferMapping(slicedA, providedMappingA);
  const mappingB = inferMapping(slicedB, providedMappingB);

  const normA = slicedA.map((r, i) =>
    normalizeRow(
      r,
      i,
      'A',
      mappingA,
      {
        locale: localeA,
        dateFormat: dateFormatA,
        tzOffsetMinutes: tzOffsetMinutesA,
        decimals,
        decimalsOverride: options.decimals,
        normalizeRefundSign,
      },
      providedMappingA,
    )
  );

  const normB = slicedB.map((r, i) =>
    normalizeRow(
      r,
      i,
      'B',
      mappingB,
      {
        locale: localeB,
        dateFormat: dateFormatB,
        tzOffsetMinutes: tzOffsetMinutesB,
        decimals,
        decimalsOverride: options.decimals,
        normalizeRefundSign,
      },
      providedMappingB,
    )
  );

  const mapA = new Map();
  const mapB = new Map();
  const noIdA = [];
  const noIdB = [];

  for (const row of normA) {
    if (!row.normalizedId) {
      noIdA.push(row);
      continue;
    }
    if (!mapA.has(row.normalizedId)) mapA.set(row.normalizedId, []);
    mapA.get(row.normalizedId).push(row);
  }

  for (const row of normB) {
    if (!row.normalizedId) {
      noIdB.push(row);
      continue;
    }
    if (!mapB.has(row.normalizedId)) mapB.set(row.normalizedId, []);
    mapB.get(row.normalizedId).push(row);
  }

  const allIds = [];
  const seenIds = new Set();
  for (const id of mapA.keys()) {
    seenIds.add(id);
    allIds.push(id);
  }
  for (const id of mapB.keys()) {
    if (!seenIds.has(id)) {
      seenIds.add(id);
      allIds.push(id);
    }
  }

  const records = [];
  const unmatchedA = [...noIdA];
  const unmatchedB = [...noIdB];

  for (const id of allIds) {
    const listA = mapA.get(id) || [];
    const listB = mapB.get(id) || [];

    if (listA.length > 1 || listB.length > 1) {
      const dupCurrencies = new Set();
      let maxDec = 0;
      let hasDec = false;
      for (const r of listA) {
        if (r.currency) dupCurrencies.add(r.currency);
        const rDec = r.decimals ?? decimals;
        if (!hasDec || rDec > maxDec) {
          maxDec = rDec;
          hasDec = true;
        }
      }
      for (const r of listB) {
        if (r.currency) dupCurrencies.add(r.currency);
        const rDec = r.decimals ?? decimals;
        if (!hasDec || rDec > maxDec) {
          maxDec = rDec;
          hasDec = true;
        }
      }
      const dec = hasDec ? maxDec : decimals;
      const dupMixedCurrency = dupCurrencies.size > 1;
      const hasInvalidAmountA = listA.some((r) => r.amountMinor === null);
      const hasInvalidAmountB = listB.some((r) => r.amountMinor === null);
      const hasInvalidAmount = hasInvalidAmountA || hasInvalidAmountB;

      const sumList = (list) =>
        list.reduce(
          (acc, r) => acc + r.amountMinor * 10 ** (dec - (r.decimals ?? decimals)),
          0,
        );

      const amountMinorA =
        listA.length > 0 && !dupMixedCurrency && !hasInvalidAmountA ? sumList(listA) : null;
      const amountMinorB =
        listB.length > 0 && !dupMixedCurrency && !hasInvalidAmountB ? sumList(listB) : null;
      const deltaMinor =
        !dupMixedCurrency && !hasInvalidAmount
          ? (amountMinorA ?? 0) - (amountMinorB ?? 0)
          : null;

      const duplicateIn =
        listA.length > 1 && listB.length > 1 ? 'both' : listA.length > 1 ? 'a' : 'b';
      const hintParts = [
        `Duplicate ID in ${duplicateIn === 'both' ? 'File A & File B' : `File ${duplicateIn.toUpperCase()}`}`,
      ];
      if (dupMixedCurrency) {
        hintParts.push(`mixed currencies (${[...dupCurrencies].join(', ')})`);
      }
      if (hasInvalidAmount) {
        hintParts.push('invalid numeric amount');
      }

      records.push({
        status: RECON_STATUS.DUPLICATE_ID,
        id: listA[0]?.id || listB[0]?.id || id,
        normalizedId: id,
        duplicateIn,
        countA: listA.length,
        countB: listB.length,
        rowA: listA[0] || null,
        rowB: listB[0] || null,
        rowsA: listA,
        rowsB: listB,
        hasInvalidAmount,
        mixedCurrency: dupMixedCurrency,
        amountMinorA,
        amountMinorB,
        amountA: minorToMajor(amountMinorA, dec),
        amountB: minorToMajor(amountMinorB, dec),
        deltaMinor,
        deltaAmount: minorToMajor(deltaMinor, dec),
        currency: dupMixedCurrency
          ? [...dupCurrencies].join('/')
          : (listA[0]?.currency || listB[0]?.currency || ''),
        decimals: dec,
        hint: hintParts.join('; '),
      });
      continue;
    }

    if (listA.length === 1 && listB.length === 1) {
      const a = listA[0];
      const b = listB[0];
      const { decA, decB, pairDecimals, scaledA, scaledB } = alignPairAmounts(a, b, decimals);
      const currencyMismatch = Boolean(a.currency && b.currency && a.currency !== b.currency);
      const amountEqual = scaledA !== null && scaledB !== null && scaledA === scaledB;

      if (!currencyMismatch && amountEqual) {
        records.push({
          status: RECON_STATUS.EXACT_MATCH,
          id: a.id || b.id,
          normalizedId: id,
          rowA: a,
          rowB: b,
          amountMinorA: a.amountMinor,
          amountMinorB: b.amountMinor,
          amountA: minorToMajor(a.amountMinor, decA),
          amountB: minorToMajor(b.amountMinor, decB),
          deltaMinor: 0,
          deltaAmount: 0,
          currency: a.currency || b.currency || '',
          decimals: pairDecimals,
          hint: '',
        });
      } else {
        const deltaMinor =
          scaledA !== null && scaledB !== null ? scaledA - scaledB : null;
        records.push({
          status: RECON_STATUS.AMOUNT_MISMATCH,
          id: a.id || b.id,
          normalizedId: id,
          rowA: a,
          rowB: b,
          amountMinorA: a.amountMinor,
          amountMinorB: b.amountMinor,
          amountA: minorToMajor(a.amountMinor, decA),
          amountB: minorToMajor(b.amountMinor, decB),
          deltaMinor,
          deltaAmount: minorToMajor(deltaMinor, pairDecimals),
          currency: currencyMismatch
            ? `${a.currency}/${b.currency}`
            : (a.currency || b.currency || ''),
          decimals: pairDecimals,
          hint: buildMismatchHint(a, b, decimals),
        });
      }
      continue;
    }

    if (listA.length === 1) {
      unmatchedA.push(listA[0]);
    } else if (listB.length === 1) {
      unmatchedB.push(listB[0]);
    }
  }

  // Pro Fuzzy Matching on remaining unmatched rows
  const matchedAIndices = new Set();
  const matchedBIndices = new Set();

  if (isPro && fuzzyMatch && unmatchedA.length > 0 && unmatchedB.length > 0) {
    const MAX_SCAN_PER_ROW = 256;
    const MAX_CANDIDATES_PER_ROW = 24;

    const windowMs =
      timeWindowHours === null || timeWindowHours === undefined
        ? null
        : Math.max(0, timeWindowHours) * 3_600_000;

    // Group unmatchedB by currency key and sort each bucket by (amountMinor, timestampMs)
    const bucketsB = new Map();
    for (let ib = 0; ib < unmatchedB.length; ib += 1) {
      const b = unmatchedB[ib];
      if (b.amountMinor === null) continue;
      if (windowMs !== null && b.timestampMs === null) continue;
      const key = b.currency || '';
      if (!bucketsB.has(key)) bucketsB.set(key, []);
      bucketsB.get(key).push({
        ib,
        row: b,
        amountMinor: b.amountMinor,
        timestampMs: b.timestampMs,
      });
    }

    for (const bucket of bucketsB.values()) {
      bucket.sort((x, y) => {
        if (x.amountMinor !== y.amountMinor) return x.amountMinor - y.amountMinor;
        const tx = x.timestampMs ?? Infinity;
        const ty = y.timestampMs ?? Infinity;
        if (tx !== ty) return tx - ty;
        return x.ib - y.ib;
      });
    }

    const allBucketKeys = [...bucketsB.keys()];
    const candidates = [];

    function evaluateEntry(a, ia, entry, targetA, scaleB, pairDecimals, rowCandidates) {
      let absTimeDelta = 0;
      let signedTimeDelta = null;
      if (windowMs !== null) {
        signedTimeDelta = a.timestampMs - entry.timestampMs;
        absTimeDelta = Math.abs(signedTimeDelta);
        if (absTimeDelta > windowMs) return false;
      } else if (a.timestampMs !== null && entry.timestampMs !== null) {
        signedTimeDelta = a.timestampMs - entry.timestampMs;
        absTimeDelta = Math.abs(signedTimeDelta);
      }

      const scaledB = entry.amountMinor * scaleB;
      rowCandidates.push({
        ia,
        ib: entry.ib,
        absAmountDelta: Math.abs(targetA - scaledB),
        absTimeDelta,
        signedTimeDelta,
        pairDecimals,
        scaledA: targetA,
        scaledB,
      });
      return true;
    }

    for (let ia = 0; ia < unmatchedA.length; ia += 1) {
      const a = unmatchedA[ia];
      if (a.amountMinor === null) continue;
      if (windowMs !== null && a.timestampMs === null) continue;

      const targetKeys = a.currency
        ? (a.currency !== '' ? [a.currency, ''] : [''])
        : allBucketKeys;

      const decA = a.decimals ?? decimals;
      const rowCandidates = [];

      for (const ccyKey of targetKeys) {
        const bucket = bucketsB.get(ccyKey);
        if (!bucket || bucket.length === 0) continue;

        const decB = bucket[0].row.decimals ?? decimals;
        const pairDecimals = Math.max(decA, decB);
        const tolMinor =
          amountToleranceMinor != null
            ? Math.max(0, Math.round(amountToleranceMinor))
            : Math.max(0, Math.round((amountTolerance ?? 0.5) * 10 ** pairDecimals));

        const scaleA = 10 ** (pairDecimals - decA);
        const scaleB = 10 ** (pairDecimals - decB);
        const targetA = a.amountMinor * scaleA;

        const minB = Math.ceil((targetA - tolMinor) / scaleB);
        const maxB = Math.floor((targetA + tolMinor) / scaleB);
        if (minB > maxB) continue;

        const lo = lowerBoundAmount(bucket, minB);
        const hi = upperBoundAmount(bucket, maxB);
        if (lo >= hi) continue;

        if (hi - lo <= MAX_SCAN_PER_ROW) {
          for (let k = lo; k < hi; k += 1) {
            evaluateEntry(a, ia, bucket[k], targetA, scaleB, pairDecimals, rowCandidates);
          }
        } else {
          // Large candidate slice: search exact-amount run by timestamp first, then expand outward
          let scanned = 0;
          const exactB = Math.round(targetA / scaleB);
          const loEq = Math.max(lo, lowerBoundAmount(bucket, exactB));
          const hiEq = Math.min(hi, upperBoundAmount(bucket, exactB));

          if (loEq < hiEq) {
            const tsPivot =
              a.timestampMs !== null
                ? lowerBoundTimestamp(bucket, loEq, hiEq, a.timestampMs)
                : loEq;
            let tLeft = tsPivot - 1;
            let tRight = tsPivot;
            while (
              (tLeft >= loEq || tRight < hiEq) &&
              scanned < MAX_SCAN_PER_ROW &&
              rowCandidates.length < MAX_CANDIDATES_PER_ROW
            ) {
              let pickRight;
              if (tLeft < loEq) {
                pickRight = true;
              } else if (tRight >= hiEq) {
                pickRight = false;
              } else if (a.timestampMs !== null) {
                const dl = Math.abs(a.timestampMs - (bucket[tLeft].timestampMs ?? Infinity));
                const dr = Math.abs(a.timestampMs - (bucket[tRight].timestampMs ?? Infinity));
                pickRight = dr <= dl;
              } else {
                pickRight = true;
              }
              const idx = pickRight ? tRight++ : tLeft--;
              scanned += 1;
              evaluateEntry(a, ia, bucket[idx], targetA, scaleB, pairDecimals, rowCandidates);
            }
          }

          let aLeft = loEq - 1;
          let aRight = hiEq;
          while (
            (aLeft >= lo || aRight < hi) &&
            scanned < MAX_SCAN_PER_ROW &&
            rowCandidates.length < MAX_CANDIDATES_PER_ROW
          ) {
            let pickRight;
            if (aLeft < lo) {
              pickRight = true;
            } else if (aRight >= hi) {
              pickRight = false;
            } else {
              const dl = Math.abs(targetA - bucket[aLeft].amountMinor * scaleB);
              const dr = Math.abs(targetA - bucket[aRight].amountMinor * scaleB);
              pickRight = dr <= dl;
            }
            const idx = pickRight ? aRight++ : aLeft--;
            scanned += 1;
            evaluateEntry(a, ia, bucket[idx], targetA, scaleB, pairDecimals, rowCandidates);
          }
        }
      }

      if (rowCandidates.length > MAX_CANDIDATES_PER_ROW) {
        rowCandidates.sort((x, y) => {
          const dx =
            x.pairDecimals === y.pairDecimals
              ? x.absAmountDelta - y.absAmountDelta
              : x.absAmountDelta / 10 ** x.pairDecimals - y.absAmountDelta / 10 ** y.pairDecimals;
          if (dx !== 0) return dx;
          if (x.absTimeDelta !== y.absTimeDelta) return x.absTimeDelta - y.absTimeDelta;
          return x.ib - y.ib;
        });
        rowCandidates.length = MAX_CANDIDATES_PER_ROW;
      }

      for (const rc of rowCandidates) {
        candidates.push(rc);
      }
    }

    candidates.sort((x, y) => {
      const dx =
        x.pairDecimals === y.pairDecimals
          ? x.absAmountDelta - y.absAmountDelta
          : x.absAmountDelta / 10 ** x.pairDecimals - y.absAmountDelta / 10 ** y.pairDecimals;
      if (dx !== 0) return dx;
      if (x.absTimeDelta !== y.absTimeDelta) return x.absTimeDelta - y.absTimeDelta;
      if (x.ia !== y.ia) return x.ia - y.ia;
      return x.ib - y.ib;
    });

    for (const c of candidates) {
      if (matchedAIndices.has(c.ia) || matchedBIndices.has(c.ib)) continue;
      matchedAIndices.add(c.ia);
      matchedBIndices.add(c.ib);

      const a = unmatchedA[c.ia];
      const b = unmatchedB[c.ib];
      const dec = c.pairDecimals;
      const decA = a.decimals ?? dec;
      const decB = b.decimals ?? dec;
      const deltaMinor = c.scaledA - c.scaledB;
      const deltaTimeHours =
        c.signedTimeDelta === null
          ? null
          : Number((c.signedTimeDelta / 3_600_000).toFixed(2));

      records.push({
        status: RECON_STATUS.FUZZY_MATCH,
        id: a.id || b.id,
        idA: a.id,
        idB: b.id,
        normalizedId: a.normalizedId || b.normalizedId,
        rowA: a,
        rowB: b,
        amountMinorA: a.amountMinor,
        amountMinorB: b.amountMinor,
        amountA: minorToMajor(a.amountMinor, decA),
        amountB: minorToMajor(b.amountMinor, decB),
        deltaMinor,
        deltaAmount: minorToMajor(deltaMinor, dec),
        deltaTimeMs: c.signedTimeDelta,
        deltaTimeHours,
        currency: a.currency || b.currency || '',
        decimals: dec,
        hint: `Fuzzy matched (±${minorToMajor(c.absAmountDelta, dec) ?? 0}${
          deltaTimeHours !== null ? `, ${deltaTimeHours >= 0 ? '+' : ''}${deltaTimeHours}h` : ''
        })`,
      });
    }
  }

  for (let ia = 0; ia < unmatchedA.length; ia += 1) {
    if (matchedAIndices.has(ia)) continue;
    const a = unmatchedA[ia];
    const dec = a.decimals ?? decimals;
    records.push({
      status: RECON_STATUS.MISSING_IN_B,
      id: a.id,
      normalizedId: a.normalizedId,
      rowA: a,
      rowB: null,
      amountMinorA: a.amountMinor,
      amountMinorB: null,
      amountA: minorToMajor(a.amountMinor, dec),
      amountB: null,
      deltaMinor: a.amountMinor ?? 0,
      deltaAmount: minorToMajor(a.amountMinor ?? 0, dec),
      currency: a.currency,
      decimals: dec,
      hint: a.normalizedId ? 'Present in File A only' : 'Missing Transaction ID in File A',
    });
  }

  for (let ib = 0; ib < unmatchedB.length; ib += 1) {
    if (matchedBIndices.has(ib)) continue;
    const b = unmatchedB[ib];
    const dec = b.decimals ?? decimals;
    records.push({
      status: RECON_STATUS.MISSING_IN_A,
      id: b.id,
      normalizedId: b.normalizedId,
      rowA: null,
      rowB: b,
      amountMinorA: null,
      amountMinorB: b.amountMinor,
      amountA: null,
      amountB: minorToMajor(b.amountMinor, dec),
      deltaMinor: -(b.amountMinor ?? 0),
      deltaAmount: minorToMajor(-(b.amountMinor ?? 0), dec),
      currency: b.currency,
      decimals: dec,
      hint: b.normalizedId ? 'Present in File B only' : 'Missing Transaction ID in File B',
    });
  }

  // Compute Summary Totals in integer minor units
  let totalVolumeAMinor = 0;
  let totalVolumeBMinor = 0;
  const currencyMap = new Map();

  function addCurrencyVolume(row, side) {
    const code = row.currency || 'UNKNOWN';
    if (!currencyMap.has(code)) {
      currencyMap.set(code, {
        currency: code,
        decimals: row.decimals ?? decimals,
        volumeAMinor: 0,
        volumeBMinor: 0,
      });
    }
    const entry = currencyMap.get(code);
    const val = row.amountMinor ?? 0;
    if (side === 'A') {
      totalVolumeAMinor += val;
      entry.volumeAMinor += val;
    } else {
      totalVolumeBMinor += val;
      entry.volumeBMinor += val;
    }
  }

  for (const r of normA) addCurrencyVolume(r, 'A');
  for (const r of normB) addCurrencyVolume(r, 'B');

  const currencyBreakdown = {};
  for (const [code, c] of currencyMap.entries()) {
    const varianceMinor = c.volumeAMinor - c.volumeBMinor;
    currencyBreakdown[code] = {
      decimals: c.decimals,
      volumeAMinor: c.volumeAMinor,
      volumeBMinor: c.volumeBMinor,
      netVarianceMinor: varianceMinor,
      volumeA: minorToMajor(c.volumeAMinor, c.decimals),
      volumeB: minorToMajor(c.volumeBMinor, c.decimals),
      netVariance: minorToMajor(varianceMinor, c.decimals),
    };
  }

  const currencyKeys = Object.keys(currencyBreakdown);
  const mixedCurrency = currencyKeys.length > 1;
  const singleCurrencyDecimals =
    currencyKeys.length === 1 ? currencyMap.get(currencyKeys[0]).decimals : decimals;

  let matchedCount = 0;
  let fuzzyMatchedCount = 0;
  let mismatchCount = 0;
  let missingInACount = 0;
  let missingInBCount = 0;
  let duplicateCount = 0;
  let duplicateRowCount = 0;

  for (const rec of records) {
    switch (rec.status) {
      case RECON_STATUS.EXACT_MATCH:
        matchedCount += 1;
        break;
      case RECON_STATUS.FUZZY_MATCH:
        fuzzyMatchedCount += 1;
        break;
      case RECON_STATUS.AMOUNT_MISMATCH:
        mismatchCount += 1;
        break;
      case RECON_STATUS.MISSING_IN_A:
        missingInACount += 1;
        break;
      case RECON_STATUS.MISSING_IN_B:
        missingInBCount += 1;
        break;
      case RECON_STATUS.DUPLICATE_ID:
        duplicateCount += 1;
        duplicateRowCount += (rec.countA || 0) + (rec.countB || 0);
        break;
      default:
        break;
    }
  }

  const netVarianceMinor = totalVolumeAMinor - totalVolumeBMinor;
  const exceptions = records.filter(
    (r) => r.status !== RECON_STATUS.EXACT_MATCH && r.status !== RECON_STATUS.FUZZY_MATCH
  );

  return {
    isPro: Boolean(isPro),
    freeRowLimit: FREE_ROW_LIMIT,
    truncatedAtFreeLimit,
    mappingA,
    mappingB,
    summary: {
      totalRowsA: normA.length,
      totalRowsB: normB.length,
      originalRowsA,
      originalRowsB,
      matchedCount,
      fuzzyMatchedCount,
      mismatchCount,
      missingInACount,
      missingInBCount,
      duplicateCount,
      duplicateRowCount,
      exceptionCount: exceptions.length,
      mixedCurrency,
      decimals: mixedCurrency ? null : singleCurrencyDecimals,
      totalVolumeAMinor: mixedCurrency ? null : totalVolumeAMinor,
      totalVolumeBMinor: mixedCurrency ? null : totalVolumeBMinor,
      netVarianceMinor: mixedCurrency ? null : netVarianceMinor,
      totalVolumeA: mixedCurrency ? null : minorToMajor(totalVolumeAMinor, singleCurrencyDecimals),
      totalVolumeB: mixedCurrency ? null : minorToMajor(totalVolumeBMinor, singleCurrencyDecimals),
      netVariance: mixedCurrency ? null : minorToMajor(netVarianceMinor, singleCurrencyDecimals),
      currencyBreakdown,
    },
    records,
    exceptions,
  };
}
