/**
 * RFC 4180 Streaming/Chunk-Friendly CSV Parser, Smart Number/Timestamp Parsers,
 * and Auto-Column Detector for Vela Recon.
 * Zero-dependency ES module (Node 18+ & modern browsers).
 */

const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW',
  'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);

const THREE_DECIMAL_CURRENCIES = new Set([
  'BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND',
]);

const DELIMITER_CANDIDATES = [',', ';', '\t', '|'];

const UNSAFE_HEADER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const ISO_4217_CURRENCIES = new Set([
  'AED', 'AFN', 'ALL', 'AMD', 'ANG', 'AOA', 'ARS', 'AUD', 'AWG', 'AZN',
  'BAM', 'BBD', 'BDT', 'BGN', 'BHD', 'BIF', 'BMD', 'BND', 'BOB', 'BOV',
  'BRL', 'BSD', 'BTN', 'BWP', 'BYN', 'BZD', 'CAD', 'CDF', 'CHE', 'CHF',
  'CHW', 'CLF', 'CLP', 'CNY', 'COP', 'COU', 'CRC', 'CUC', 'CUP', 'CVE',
  'CZK', 'DJF', 'DKK', 'DOP', 'DZD', 'EGP', 'ERN', 'ETB', 'EUR', 'FJD',
  'FKP', 'GBP', 'GEL', 'GHS', 'GIP', 'GMD', 'GNF', 'GTQ', 'GYD', 'HKD',
  'HNL', 'HRK', 'HTG', 'HUF', 'IDR', 'ILS', 'INR', 'IQD', 'IRR', 'ISK',
  'JMD', 'JOD', 'JPY', 'KES', 'KGS', 'KHR', 'KMF', 'KPW', 'KRW', 'KWD',
  'KYD', 'KZT', 'LAK', 'LBP', 'LKR', 'LRD', 'LSL', 'LYD', 'MAD', 'MDL',
  'MGA', 'MKD', 'MMK', 'MNT', 'MOP', 'MRU', 'MUR', 'MVR', 'MWK', 'MXN',
  'MXV', 'MYR', 'MZN', 'NAD', 'NGN', 'NIO', 'NOK', 'NPR', 'NZD', 'OMR',
  'PAB', 'PEN', 'PGK', 'PHP', 'PKR', 'PLN', 'PYG', 'QAR', 'RON', 'RSD',
  'RUB', 'RWF', 'SAR', 'SBD', 'SCR', 'SDG', 'SEK', 'SGD', 'SHP', 'SLE',
  'SLL', 'SOS', 'SRD', 'SSP', 'STN', 'SVC', 'SYP', 'SZL', 'THB', 'TJS',
  'TMT', 'TND', 'TOP', 'TRY', 'TTD', 'TWD', 'TZS', 'UAH', 'UGX', 'USD',
  'USN', 'UYI', 'UYU', 'UYW', 'UZS', 'VED', 'VES', 'VND', 'VUV', 'WST',
  'XAF', 'XAG', 'XAU', 'XBA', 'XBB', 'XBC', 'XBD', 'XCD', 'XDR', 'XOF',
  'XPD', 'XPF', 'XPT', 'XSU', 'XTS', 'XUA', 'XXX', 'YER', 'ZAR', 'ZMW',
  'ZWL',
]);

/**
 * Strip a leading UTF-8 BOM (\uFEFF) if present.
 */
export function stripBom(text) {
  if (typeof text !== 'string') return '';
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Detect the most consistent CSV delimiter from the first few logical rows.
 * Ignores delimiters inside double-quoted fields.
 */
export function detectDelimiter(text, candidates = DELIMITER_CANDIDATES) {
  const clean = stripBom(text);
  if (!clean) return ',';

  const maxSampleLines = 10;
  const countsPerLine = [];
  let currentCounts = new Map(candidates.map((d) => [d, 0]));
  let inQuotes = false;
  let hasContentInLine = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === '"') {
      hasContentInLine = true;
      if (inQuotes && clean[i + 1] === '"') {
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (!inQuotes && (ch === '\n' || ch === '\r')) {
      if (ch === '\r' && clean[i + 1] === '\n') {
        i += 1;
      }
      if (hasContentInLine) {
        countsPerLine.push(currentCounts);
        if (countsPerLine.length >= maxSampleLines) break;
      }
      currentCounts = new Map(candidates.map((d) => [d, 0]));
      hasContentInLine = false;
      continue;
    }

    hasContentInLine = true;
    if (!inQuotes && currentCounts.has(ch)) {
      currentCounts.set(ch, currentCounts.get(ch) + 1);
    }
  }

  if (hasContentInLine && countsPerLine.length < maxSampleLines) {
    countsPerLine.push(currentCounts);
  }

  if (countsPerLine.length === 0) return ',';

  let bestDelimiter = ',';
  let bestScore = -1;

  for (const delim of candidates) {
    const lineCounts = countsPerLine.map((m) => m.get(delim) || 0);
    const nonZeroLines = lineCounts.filter((c) => c > 0).length;
    if (nonZeroLines === 0) continue;

    const first = lineCounts[0];
    const allMatch = lineCounts.every((c) => c === first && c > 0);
    const mean = lineCounts.reduce((a, b) => a + b, 0) / lineCounts.length;
    const variance =
      lineCounts.reduce((acc, c) => acc + (c - mean) ** 2, 0) / lineCounts.length;

    // Prefer delimiters present consistently across all sampled lines with lowest variance.
    const score =
      (allMatch ? 1_000_000 : 0) +
      (nonZeroLines / lineCounts.length) * 10_000 -
      variance * 100 +
      Math.min(mean, 50);

    if (score > bestScore) {
      bestScore = score;
      bestDelimiter = delim;
    }
  }

  return bestDelimiter;
}

/**
 * Create an RFC 4180 streaming/chunk-friendly CSV parser.
 */
export function createCsvStreamParser(options = {}) {
  const {
    delimiter: requestedDelimiter = 'auto',
    header = true,
    maxRows = Infinity,
    trimHeaders = true,
    skipEmptyLines = true,
    onRow = null,
  } = options;

  let activeDelimiter = requestedDelimiter === 'auto' ? null : requestedDelimiter;
  let sniffBuffer = '';
  let isFirstChunk = true;
  let finished = false;
  const decoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;

  // RFC 4180 state machine
  let inQuotes = false;
  let justClosedQuote = false;
  let pendingCr = false;
  let currentField = '';
  let currentRow = [];
  let headers = null;
  let headerSlots = null;
  let usedHeaderKeys = null;
  let totalDataRows = 0;
  let truncated = false;
  const rows = [];

  function emitRecord(fields) {
    if (skipEmptyLines && fields.length === 1 && fields[0] === '') {
      return;
    }

    if (header && headers === null) {
      usedHeaderKeys = new Set();
      headers = [];
      headerSlots = fields.map((h, idx) => {
        const cleaned = trimHeaders ? h.trim() : h;
        const base = cleaned.length > 0 ? cleaned : `column_${idx + 1}`;
        if (UNSAFE_HEADER_KEYS.has(base)) {
          return null;
        }
        let uniqueName = base;
        if (usedHeaderKeys.has(uniqueName)) {
          let suffix = 2;
          while (usedHeaderKeys.has(`${base}_${suffix}`) || UNSAFE_HEADER_KEYS.has(`${base}_${suffix}`)) {
            suffix += 1;
          }
          uniqueName = `${base}_${suffix}`;
        }
        usedHeaderKeys.add(uniqueName);
        headers.push(uniqueName);
        return uniqueName;
      });
      return;
    }

    if (totalDataRows >= maxRows) {
      truncated = true;
      return;
    }

    let record;
    if (header && headerSlots) {
      record = {};
      for (let i = 0; i < headerSlots.length; i += 1) {
        const key = headerSlots[i];
        if (!key || UNSAFE_HEADER_KEYS.has(key)) continue;
        record[key] = i < fields.length ? fields[i] : '';
      }
      for (let i = headerSlots.length; i < fields.length; i += 1) {
        let extraIdx = i - headerSlots.length + 1;
        let extraKey = `_extra_${extraIdx}`;
        while (usedHeaderKeys && usedHeaderKeys.has(extraKey)) {
          extraIdx += 1;
          extraKey = `_extra_${extraIdx}`;
        }
        record[extraKey] = fields[i];
      }
    } else {
      record = fields;
    }

    const rowIndex = totalDataRows;
    totalDataRows += 1;

    if (typeof onRow === 'function') {
      onRow(record, rowIndex);
    } else {
      rows.push(record);
    }
  }

  function processText(text) {
    if (!text) return;

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];

      if (pendingCr) {
        pendingCr = false;
        if (ch === '\n') {
          continue;
        }
      }

      if (inQuotes) {
        if (ch === '"') {
          inQuotes = false;
          justClosedQuote = true;
        } else {
          currentField += ch;
        }
        continue;
      }

      if (justClosedQuote) {
        justClosedQuote = false;
        if (ch === '"') {
          // Escaped quote "" inside quoted field
          currentField += '"';
          inQuotes = true;
          continue;
        }
      }

      if (ch === '"' && currentField.length === 0) {
        inQuotes = true;
        continue;
      }

      if (ch === activeDelimiter) {
        currentRow.push(currentField);
        currentField = '';
        continue;
      }

      if (ch === '\r' || ch === '\n') {
        if (ch === '\r') {
          pendingCr = true;
        }
        currentRow.push(currentField);
        currentField = '';
        emitRecord(currentRow);
        currentRow = [];
        continue;
      }

      currentField += ch;
    }
  }

  function decodeChunk(chunk) {
    if (typeof chunk === 'string') return chunk;
    if (chunk instanceof Uint8Array || ArrayBuffer.isView(chunk) || chunk instanceof ArrayBuffer) {
      if (!decoder) {
        throw new Error('TextDecoder is unavailable in this runtime');
      }
      return decoder.decode(chunk, { stream: true });
    }
    return String(chunk ?? '');
  }

  function countNewlinesOutsideQuotes(str) {
    let lines = 0;
    let q = false;
    for (let i = 0; i < str.length; i += 1) {
      const c = str[i];
      if (c === '"') {
        if (q && str[i + 1] === '"') {
          i += 1;
        } else {
          q = !q;
        }
      } else if (!q && c === '\n') {
        lines += 1;
      }
    }
    return lines;
  }

  return {
    push(chunk) {
      if (finished) {
        throw new Error('Cannot push to finished CSV stream parser');
      }
      let text = decodeChunk(chunk);
      if (isFirstChunk && text.length > 0) {
        text = stripBom(text);
        isFirstChunk = false;
      }
      if (!text) return;

      if (activeDelimiter === null) {
        sniffBuffer += text;
        if (countNewlinesOutsideQuotes(sniffBuffer) >= 5 || sniffBuffer.length >= 65536) {
          activeDelimiter = detectDelimiter(sniffBuffer);
          const buffered = sniffBuffer;
          sniffBuffer = '';
          processText(buffered);
        }
        return;
      }

      processText(text);
    },

    finish() {
      if (finished) {
        return {
          delimiter: activeDelimiter || ',',
          headers: headers || [],
          rows,
          totalDataRows,
          truncated,
        };
      }
      finished = true;

      if (decoder) {
        let tail = decoder.decode();
        if (isFirstChunk && tail.length > 0) {
          tail = stripBom(tail);
          isFirstChunk = false;
        }
        if (tail) {
          if (activeDelimiter === null) {
            sniffBuffer += tail;
          } else {
            processText(tail);
          }
        }
      }

      if (activeDelimiter === null) {
        activeDelimiter = detectDelimiter(sniffBuffer);
        const buffered = sniffBuffer;
        sniffBuffer = '';
        processText(buffered);
      }

      if (currentField.length > 0 || currentRow.length > 0 || inQuotes || justClosedQuote) {
        currentRow.push(currentField);
        currentField = '';
        emitRecord(currentRow);
        currentRow = [];
      }

      return {
        delimiter: activeDelimiter || ',',
        headers: headers || [],
        rows,
        totalDataRows,
        truncated,
      };
    },
  };
}

/**
 * Parse a complete CSV string in a single call.
 */
export function parseCsv(text, options = {}) {
  const parser = createCsvStreamParser(options);
  if (text !== undefined && text !== null) {
    parser.push(text);
  }
  return parser.finish();
}

/**
 * Resolve decimal precision for a currency code.
 */
export function getCurrencyDecimals(currency, fallback = 2) {
  if (!currency || typeof currency !== 'string') return fallback;
  const code = currency.trim().toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(code)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(code)) return 3;
  return fallback;
}

const US_THOUSANDS_RE = /^\d{1,3}(?:,\d{3})+$/;
const EU_THOUSANDS_RE = /^\d{1,3}(?:\.\d{3})+$/;
const SCIENTIFIC_RE = /^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/;

function expandScientificNotation(sciStr) {
  const m = sciStr.match(SCIENTIFIC_RE);
  if (!m) return null;
  const intDigits = m[1];
  const fracDigits = m[2] || '';
  const exp = Number(m[3]);
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 400) return null;

  let integerPart;
  let fractionPart = '';
  if (exp >= 0) {
    if (exp >= fracDigits.length) {
      integerPart = intDigits + fracDigits + '0'.repeat(exp - fracDigits.length);
    } else {
      integerPart = intDigits + fracDigits.slice(0, exp);
      fractionPart = fracDigits.slice(exp);
    }
  } else {
    const shift = -exp;
    if (shift < intDigits.length) {
      integerPart = intDigits.slice(0, intDigits.length - shift);
      fractionPart = intDigits.slice(intDigits.length - shift) + fracDigits;
    } else {
      integerPart = '0';
      fractionPart = '0'.repeat(shift - intDigits.length) + intDigits + fracDigits;
    }
  }

  integerPart = integerPart.replace(/^0+(?=\d)/, '') || '0';
  return { integerPart, fractionPart };
}

function stripLeadingCurrencyTokens(input) {
  let s = input.trim();
  while (s.length > 0) {
    const symMatch = s.match(/^[€$£¥₫₩฿₹]\s*/);
    if (symMatch) {
      s = s.slice(symMatch[0].length).trim();
      continue;
    }
    const prefixedDollarMatch = s.match(/^(?:US|HK|C|A|S|R)\$\s*/i);
    if (prefixedDollarMatch) {
      s = s.slice(prefixedDollarMatch[0].length).trim();
      continue;
    }
    const isoMatch = s.match(/^([A-Za-z]{3})(?=[^A-Za-z]|$)\s*/);
    if (isoMatch && ISO_4217_CURRENCIES.has(isoMatch[1].toUpperCase())) {
      s = s.slice(isoMatch[0].length).trim();
      continue;
    }
    break;
  }
  return s;
}

function stripTrailingCurrencyTokens(input) {
  let s = input.trim();
  while (s.length > 0) {
    const symMatch = s.match(/\s*[€$£¥₫₩฿₹]$/);
    if (symMatch) {
      s = s.slice(0, -symMatch[0].length).trim();
      continue;
    }
    const prefixedDollarMatch = s.match(/\s*(?:US|HK|C|A|S|R)\$$/i);
    if (prefixedDollarMatch) {
      s = s.slice(0, -prefixedDollarMatch[0].length).trim();
      continue;
    }
    const isoMatch = s.match(/\s*([A-Za-z]{3})$/);
    if (isoMatch) {
      const prefixIdx = s.length - isoMatch[0].length;
      const prevChar = prefixIdx > 0 ? s[prefixIdx - 1] : '';
      if ((!prevChar || !/[A-Za-z]/.test(prevChar)) && ISO_4217_CURRENCIES.has(isoMatch[1].toUpperCase())) {
        s = s.slice(0, prefixIdx).trim();
        continue;
      }
    }
    break;
  }
  return s;
}

/**
 * Normalize a raw numeric/currency string into `{ sign, integerPart, fractionPart }`
 * without using IEEE-754 floating point arithmetic.
 * Returns null if the input is not a valid number/currency string.
 */
function normalizeNumericString(raw, locale = 'auto') {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    const str = String(raw);
    const sign = str.startsWith('-') ? -1 : 1;
    const unsigned = sign < 0 ? str.slice(1) : str;
    if (SCIENTIFIC_RE.test(unsigned)) {
      const expanded = expandScientificNotation(unsigned);
      return expanded ? { sign, ...expanded } : null;
    }
    const [intPart = '0', fracPart = ''] = unsigned.split('.');
    return { sign, integerPart: intPart || '0', fractionPart: fracPart };
  }

  if (typeof raw !== 'string') return null;
  let str = raw.trim();
  if (!str) return null;

  let sign = 1;

  // Strip outer valid currency tokens (e.g., "$(12.00)" or "USD (12.00)")
  str = stripTrailingCurrencyTokens(stripLeadingCurrencyTokens(str));

  // Accounting parentheses: (1,234.56) or ($12.00)
  if (str.startsWith('(') && str.endsWith(')')) {
    const inner = str.slice(1, -1).trim();
    if (!inner || inner.includes('(') || inner.includes(')')) return null;
    sign = -1;
    str = inner;
  }

  // Trailing sign
  str = str.trim();
  if (str.endsWith('-')) {
    sign = -1;
    str = str.slice(0, -1).trim();
  } else if (str.endsWith('+')) {
    str = str.slice(0, -1).trim();
  }

  // Strip valid currency symbols / ISO-4217 codes around the number
  str = stripTrailingCurrencyTokens(stripLeadingCurrencyTokens(str));

  // Leading sign
  if (str.startsWith('-')) {
    sign = -1;
    str = str.slice(1).trim();
  } else if (str.startsWith('+')) {
    str = str.slice(1).trim();
  }

  // Strip valid currency symbols that sat between sign and digits (e.g., -$42.50, -US$ 42.50)
  str = stripTrailingCurrencyTokens(stripLeadingCurrencyTokens(str));

  // Support scientific notation (e.g., 1e-7, 1.5E+3)
  if (SCIENTIFIC_RE.test(str)) {
    const expanded = expandScientificNotation(str);
    return expanded ? { sign, ...expanded } : null;
  }

  // Remove space / NBSP / apostrophe thousand separators
  str = str.replace(/[\s\u00a0']/g, '');

  if (!str || !/^[0-9.,]+$/.test(str)) {
    return null;
  }

  const dotCount = (str.match(/\./g) || []).length;
  const commaCount = (str.match(/,/g) || []).length;

  let decimalSep = null;

  if (locale === 'us') {
    if (dotCount === 1 && commaCount >= 0) {
      decimalSep = '.';
    } else if (dotCount > 1) {
      return null;
    } else if (dotCount === 0 && commaCount === 1) {
      // In US locale, comma is strictly thousands separator if 3 digits follow
      const after = str.split(',')[1];
      if (after.length !== 3) {
        decimalSep = ',';
      }
    }
  } else if (locale === 'eu') {
    if (commaCount === 1) {
      decimalSep = ',';
    } else if (commaCount > 1) {
      return null;
    } else if (commaCount === 0 && dotCount === 1) {
      const after = str.split('.')[1];
      if (after.length !== 3) {
        decimalSep = '.';
      }
    }
  } else {
    // Auto disambiguation
    if (dotCount > 0 && commaCount > 0) {
      const lastDot = str.lastIndexOf('.');
      const lastComma = str.lastIndexOf(',');
      decimalSep = lastDot > lastComma ? '.' : ',';
    } else if (commaCount === 1) {
      const [before, after] = str.split(',');
      // 1,234 -> thousands separator in US; 42,50 or 0,5 or 12,3456 -> EU decimal
      if (after.length === 3 && before.length >= 1 && before.length <= 3 && !before.startsWith('0')) {
        decimalSep = null;
      } else {
        decimalSep = ',';
      }
    } else if (commaCount > 1) {
      // Multiple commas -> thousands separators (1,234,567)
      decimalSep = null;
    } else if (dotCount === 1) {
      decimalSep = '.';
    } else if (dotCount > 1) {
      // Multiple dots -> EU thousands separators (1.234.567)
      decimalSep = null;
    }
  }

  let integerPart;
  let fractionPart = '';

  if (decimalSep) {
    const idx = str.lastIndexOf(decimalSep);
    const left = str.slice(0, idx);
    const right = str.slice(idx + 1);
    const thousandsSep = decimalSep === '.' ? ',' : '.';
    if (!/^\d+$/.test(right) || left.includes(decimalSep)) {
      return null;
    }
    if (left.includes(thousandsSep)) {
      const thousandsRe = thousandsSep === ',' ? US_THOUSANDS_RE : EU_THOUSANDS_RE;
      if (!thousandsRe.test(left)) {
        return null;
      }
      integerPart = left.split(thousandsSep).join('');
    } else {
      if (!/^\d*$/.test(left)) {
        return null;
      }
      integerPart = left;
    }
    fractionPart = right;
  } else {
    if (commaCount > 0 && dotCount > 0) {
      return null;
    }
    if (commaCount > 0) {
      if (!US_THOUSANDS_RE.test(str)) {
        return null;
      }
      integerPart = str.split(',').join('');
    } else if (dotCount > 0) {
      if (!EU_THOUSANDS_RE.test(str)) {
        return null;
      }
      integerPart = str.split('.').join('');
    } else {
      if (!/^\d+$/.test(str)) {
        return null;
      }
      integerPart = str;
    }
  }

  integerPart = integerPart.replace(/^0+(?=\d)/, '') || '0';
  return { sign, integerPart, fractionPart };
}

/**
 * Parse US/EU formatted numbers into a JS Number (or null if invalid).
 */
export function parseSmartNumber(raw, options = {}) {
  const { locale = 'auto' } = options;
  const parts = normalizeNumericString(raw, locale);
  if (!parts) return null;

  const composed = parts.fractionPart
    ? `${parts.integerPart}.${parts.fractionPart}`
    : parts.integerPart;
  const value = Number(composed);
  if (!Number.isFinite(value)) return null;
  if (value === 0) return 0;
  return parts.sign < 0 ? -value : value;
}

/**
 * Parse US/EU monetary strings directly into exact integer minor units (e.g., cents).
 * Uses string digit scaling with half-up rounding to avoid IEEE-754 float drift.
 */
export function parseMoneyToMinorUnits(raw, options = {}) {
  const { locale = 'auto', currency = null } = options;
  const decimals =
    typeof options.decimals === 'number'
      ? options.decimals
      : getCurrencyDecimals(currency, 2);

  const parts = normalizeNumericString(raw, locale);
  if (!parts) return null;

  let intVal = Number(parts.integerPart);
  if (!Number.isSafeInteger(intVal)) return null;

  const padded = (parts.fractionPart + '0'.repeat(decimals + 1)).slice(0, decimals + 1);
  const keptStr = decimals > 0 ? padded.slice(0, decimals) : '';
  const roundDigit = Number(padded[decimals] || '0');

  let minor = intVal * 10 ** decimals + (keptStr ? Number(keptStr) : 0);
  if (roundDigit >= 5) {
    minor += 1;
  }

  if (!Number.isSafeInteger(minor)) return null;
  if (minor === 0) return 0;
  return parts.sign < 0 ? -minor : minor;
}

function isValidCalendarDate(year, month, day, hour = 0, minute = 0, second = 0) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/**
 * Parse ISO-8601, common US/EU dates, or Unix epochs into UTC epoch milliseconds (or null).
 */
export function parseTimestamp(value, options = {}) {
  const { dateFormat = 'auto', tzOffsetMinutes = 0 } = options;

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    // Heuristic: < 1e11 is seconds (~year 5138), otherwise milliseconds
    return Math.abs(value) < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }

  if (typeof value !== 'string') return null;
  const str = value.trim();
  if (!str) return null;

  // Numeric Unix timestamp string (10-digit seconds or 13-digit ms)
  if (/^\d{10}$/.test(str)) {
    return Number(str) * 1000;
  }
  if (/^\d{13}$/.test(str)) {
    return Number(str);
  }

  // ISO-8601 or YYYY-MM-DD / YYYY/MM/DD with optional time and TZ offset
  const isoMatch = str.match(
    /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?(?:\s*(Z|[+-]\d{2}:?\d{2}))?$/i
  );
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    const hour = isoMatch[4] ? Number(isoMatch[4]) : 0;
    const minute = isoMatch[5] ? Number(isoMatch[5]) : 0;
    const second = isoMatch[6] ? Number(isoMatch[6]) : 0;
    const ms = isoMatch[7] ? Number(isoMatch[7].padEnd(3, '0')) : 0;
    const tzPart = isoMatch[8];

    if (!isValidCalendarDate(year, month, day, hour, minute, second)) {
      return null;
    }

    let utcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms);
    if (tzPart) {
      if (tzPart.toUpperCase() === 'Z') {
        return utcMs;
      }
      const cleanTz = tzPart.replace(':', '');
      const sign = cleanTz[0] === '-' ? -1 : 1;
      const tzH = Number(cleanTz.slice(1, 3));
      const tzM = Number(cleanTz.slice(3, 5));
      if (tzH > 23 || tzM > 59) return null;
      const offsetMs = sign * (tzH * 60 + tzM) * 60_000;
      return utcMs - offsetMs;
    }

    return utcMs - tzOffsetMinutes * 60_000;
  }

  // MM/DD/YYYY or DD/MM/YYYY (slash or dash) with optional time
  const slashMatch = str.match(
    /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/
  );
  if (slashMatch) {
    const p1 = Number(slashMatch[1]);
    const p2 = Number(slashMatch[2]);
    const year = Number(slashMatch[3]);
    const hour = slashMatch[4] ? Number(slashMatch[4]) : 0;
    const minute = slashMatch[5] ? Number(slashMatch[5]) : 0;
    const second = slashMatch[6] ? Number(slashMatch[6]) : 0;

    let month;
    let day;
    if (p1 > 12 && p2 <= 12) {
      day = p1;
      month = p2;
    } else if (p2 > 12 && p1 <= 12) {
      month = p1;
      day = p2;
    } else if (dateFormat === 'dmy') {
      day = p1;
      month = p2;
    } else {
      month = p1;
      day = p2;
    }

    if (!isValidCalendarDate(year, month, day, hour, minute, second)) {
      return null;
    }

    return Date.UTC(year, month - 1, day, hour, minute, second) - tzOffsetMinutes * 60_000;
  }

  // Month-name fallback (e.g., "Dec 21, 2026 10:00:00")
  if (/[A-Za-z]{3}/.test(str)) {
    const parsed = Date.parse(str);
    if (!Number.isNaN(parsed)) {
      const hasExplicitTz = /(?:GMT|UTC|Z|[+-]\d{2}:?\d{2})$/i.test(str);
      return hasExplicitTz ? parsed : parsed - tzOffsetMinutes * 60_000;
    }
  }

  return null;
}

const COLUMN_PATTERNS = {
  id: [
    /^transaction[\s_-]?id$/,
    /^txn[\s_-]?id$/,
    /^tx[\s_-]?id$/,
    /^payment[\s_-]?intent(?:[\s_-]?id)?$/,
    /^balance[\s_-]?transaction(?:[\s_-]?id)?$/,
    /^order[\s_-]?id$/,
    /^reference(?:[\s_-]?(?:id|no|number))?$/,
    /^ref(?:[\s_-]?(?:id|no|num))?$/,
    /^id$/,
    /(?:transaction|txn|payment|order|invoice|settlement).*id$/,
    /(?:^|_)id$/,
  ],
  amount: [
    /^amount$/,
    /^gross(?:[\s_-]?amount)?$/,
    /^total(?:[\s_-]?amount)?$/,
    /^transaction[\s_-]?amount$/,
    /^settlement[\s_-]?amount$/,
    /^value$/,
    /amount/,
  ],
  date: [
    /^timestamp$/,
    /^created(?:[\s_-]?at)?$/,
    /^created[\s_-]?utc$/,
    /^transaction[\s_-]?date$/,
    /^posting[\s_-]?date$/,
    /^value[\s_-]?date$/,
    /^available[\s_-]?on$/,
    /^date$/,
    /date|time|created|posted/,
  ],
  currency: [
    /^currency(?:[\s_-]?code)?$/,
    /^ccy$/,
    /^curr$/,
    /currency/,
  ],
  status: [
    /^status$/,
    /^state$/,
    /^type$/,
    /^transaction[\s_-]?type$/,
    /^payment[\s_-]?status$/,
    /status|state/,
  ],
  fee: [
    /^fee$/,
    /^fees$/,
    /^processing[\s_-]?fee$/,
    /^gateway[\s_-]?fee$/,
    /^commission$/,
    /fee/,
  ],
  net: [
    /^net(?:[\s_-]?amount)?$/,
  ],
  debit: [
    /^debit$/,
    /^withdrawal$/,
    /^paid[\s_-]?out$/,
  ],
  credit: [
    /^credit$/,
    /^deposit$/,
    /^paid[\s_-]?in$/,
  ],
};

/**
 * Auto-detect likely financial reconciliation columns from CSV headers.
 * Returns `{ id, amount, date, currency, status, fee, net, debit, credit }`.
 */
export function detectColumns(headers = []) {
  const result = {
    id: null,
    amount: null,
    date: null,
    currency: null,
    status: null,
    fee: null,
    net: null,
    debit: null,
    credit: null,
  };

  if (!Array.isArray(headers) || headers.length === 0) {
    return result;
  }

  const normalized = headers.map((h) => ({
    raw: h,
    norm: String(h ?? '').trim().toLowerCase(),
  }));

  const usedHeaders = new Set();

  // Detection order ensures specialized columns (net/fee/debit/credit) don't steal primary amount/id.
  const roleOrder = ['net', 'fee', 'debit', 'credit', 'currency', 'status', 'date', 'amount', 'id'];

  for (const role of roleOrder) {
    const patterns = COLUMN_PATTERNS[role];
    let matchedHeader = null;

    for (const pattern of patterns) {
      for (const entry of normalized) {
        if (usedHeaders.has(entry.raw)) continue;
        // Skip unrelated IDs like customer_id / user_id when looking for transaction ID
        if (
          role === 'id' &&
          /^(?:customer|user|account|merchant|card|session)[\s_-]?id$/.test(entry.norm)
        ) {
          continue;
        }
        if (pattern.test(entry.norm)) {
          matchedHeader = entry.raw;
          break;
        }
      }
      if (matchedHeader) break;
    }

    if (matchedHeader) {
      result[role] = matchedHeader;
      usedHeaders.add(matchedHeader);
    }
  }

  return result;
}
