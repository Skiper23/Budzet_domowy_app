'use strict';

const { round2, makeImportHash } = require('./db');

// Exact Windows-1250 -> Unicode mapping for bytes 0x80..0xFF (guaranteed Polish diacritics fallback)
const WIN1250_MAP = [
  0x20AC,0x0081,0x201A,0x0083,0x201E,0x2026,0x2020,0x2021,0x0088,0x2030,0x0160,0x2039,0x015A,0x0164,0x017D,0x0179,
  0x0090,0x2018,0x2019,0x201C,0x201D,0x2022,0x2013,0x2014,0x0098,0x2122,0x0161,0x203A,0x015B,0x0165,0x017E,0x017A,
  0x00A0,0x02C7,0x02D8,0x0141,0x00A4,0x0104,0x00A6,0x00A7,0x00A8,0x00A9,0x015E,0x00AB,0x00AC,0x00AD,0x00AE,0x017B,
  0x00B0,0x00B1,0x02DB,0x0142,0x00B4,0x00B5,0x00B6,0x00B7,0x00B8,0x0105,0x015F,0x00BB,0x013D,0x02DD,0x013E,0x017C,
  0x0154,0x00C1,0x00C2,0x0102,0x00C4,0x0139,0x0106,0x00C7,0x010C,0x00C9,0x0118,0x00CB,0x011A,0x00CD,0x00CE,0x010E,
  0x0110,0x0143,0x0147,0x00D3,0x00D4,0x0150,0x00D6,0x00D7,0x0158,0x016E,0x00DA,0x0170,0x00DC,0x00DD,0x0162,0x00DF,
  0x0155,0x00E1,0x00E2,0x0103,0x00E4,0x013A,0x0107,0x00E7,0x010D,0x00E9,0x0119,0x00EB,0x011B,0x00ED,0x00EE,0x010F,
  0x0111,0x0144,0x0148,0x00F3,0x00F4,0x0151,0x00F6,0x00F7,0x0159,0x016F,0x00FA,0x0171,0x00FC,0x00FD,0x0163,0x02D9
];

function decodeWin1250(buf) {
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    out += b < 0x80 ? String.fromCharCode(b) : String.fromCharCode(WIN1250_MAP[b - 0x80]);
  }
  return out;
}

function decodeBuffer(buf, preferredEncoding = 'auto') {
  if (preferredEncoding === 'windows-1250') {
    return { text: decodeWin1250(buf).replace(/^\uFEFF/, ''), encoding: 'windows-1250' };
  }
  // Check UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return { text: buf.subarray(3).toString('utf8'), encoding: 'utf-8' };
  }
  if (preferredEncoding === 'utf-8') {
    return { text: buf.toString('utf8').replace(/^\uFEFF/, ''), encoding: 'utf-8' };
  }
  // Auto-detect: try strict UTF-8 decoder first
  try {
    const strict = new TextDecoder('utf-8', { fatal: true });
    const text = strict.decode(buf).replace(/^\uFEFF/, '');
    return { text, encoding: 'utf-8' };
  } catch (_) {
    return { text: decodeWin1250(buf).replace(/^\uFEFF/, ''), encoding: 'windows-1250' };
  }
}

function parseCsvLine(line, sep) {
  const result = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === sep && !inQuotes) {
      result.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  result.push(cur.trim());
  return result;
}

function detectSeparator(lines) {
  const candidates = [';', ',', '\t'];
  const sample = lines.slice(0, 30);
  let bestSep = ';';
  let bestScore = -1;
  for (const sep of candidates) {
    const counts = sample.map(l => parseCsvLine(l, sep).length).filter(c => c >= 3);
    if (counts.length === 0) continue;
    const freq = {};
    counts.forEach(c => { freq[c] = (freq[c] || 0) + 1; });
    const maxMode = Math.max(...Object.values(freq));
    const score = maxMode * 10 + counts.reduce((a, b) => a + b, 0) / counts.length;
    if (score > bestScore) {
      bestScore = score;
      bestSep = sep;
    }
  }
  return bestSep;
}

function normalizeHeader(h) {
  return String(h || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function detectHeaderRow(rows) {
  const headerKeywords = [
    'data', 'date', 'kwota', 'amount', 'opis', 'tytul', 'odbiorca', 'nadawca',
    'kontrahent', 'obciazenia', 'uznania', 'operacji', 'ksiegowania', 'waluta', 'saldo'
  ];
  let bestIdx = 0;
  let bestScore = -1;
  const maxScan = Math.min(rows.length, 35);
  for (let i = 0; i < maxScan; i++) {
    const row = rows[i];
    if (row.length < 3) continue;
    let score = 0;
    for (const cell of row) {
      const n = normalizeHeader(cell);
      if (headerKeywords.some(k => n.includes(k))) score += 2;
    }
    if (score > bestScore && score >= 4) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestScore >= 4 ? bestIdx : 0;
}

function parsePolishDate(str) {
  const s = String(str || '').trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[-./](\d{1,2})[-./](\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}

function parsePolishAmount(str) {
  if (str === null || str === undefined) return NaN;
  let s = String(str).trim();
  if (!s) return NaN;
  // Remove currency tokens & spaces (including non-breaking space)
  s = s.replace(/[A-Za-zPLNplnEUR€złZŁ\u00A0\s]+/g, '');
  if (!s) return NaN;
  // If both ',' and '.' appear, treat the last one as decimal separator
  if (s.includes(',') && s.includes('.')) {
    if (s.lastIndexOf(',') > s.lastIndexOf('.')) {
      s = s.replace(/\./g, '').replace(',', '.');
    } else {
      s = s.replace(/,/g, '');
    }
  } else if (s.includes(',')) {
    s = s.replace(',', '.');
  }
  const num = parseFloat(s);
  return Number.isFinite(num) ? round2(num) : NaN;
}

function autoDetectColumns(headers) {
  const norm = headers.map(normalizeHeader);
  const findIdx = (patterns) => norm.findIndex(h => patterns.some(p => h.includes(p)));

  let dateCol = findIdx(['data operacji', 'data transakcji', 'data ksiegowania', 'data waluty', 'data', 'date']);
  if (dateCol < 0) dateCol = 0;

  let debitCol = findIdx(['obciazeni', 'wydat', 'kwota obciaz', 'debit']);
  let creditCol = findIdx(['uznani', 'wplyw', 'credit']);
  let amountCol = -1;

  if (debitCol < 0 && creditCol < 0) {
    amountCol = findIdx(['kwota operacji', 'kwota', 'wartosc', 'amount']);
    if (amountCol < 0) {
      // Fallback: avoid dateCol
      amountCol = Math.min(headers.length - 1, Math.max(0, headers.length - 2));
    }
  }

  // Collect all likely description columns (e.g., Odbiorca + Tytuł + Opis)
  const descKeywords = ['tytul', 'odbiorca', 'nadawca', 'kontrahent', 'opis', 'nazwa', 'szczegoly', 'description', 'title'];
  const descCols = [];
  norm.forEach((h, idx) => {
    if (idx === dateCol || idx === amountCol || idx === debitCol || idx === creditCol) return;
    if (descKeywords.some(k => h.includes(k))) descCols.push(idx);
  });
  if (descCols.length === 0) {
    for (let i = 0; i < headers.length; i++) {
      if (i !== dateCol && i !== amountCol && i !== debitCol && i !== creditCol) {
        descCols.push(i);
        break;
      }
    }
  }
  if (descCols.length === 0) descCols.push(Math.min(1, headers.length - 1));

  return {
    dateCol,
    descCols,
    amountCol,
    debitCol: debitCol >= 0 ? debitCol : null,
    creditCol: creditCol >= 0 ? creditCol : null
  };
}

function previewCsv(db, { contentBase64, rawText, mapping = null }) {
  let buf;
  if (contentBase64) {
    const clean = String(contentBase64).replace(/^data:[^;]+;base64,/, '');
    buf = Buffer.from(clean, 'base64');
  } else {
    buf = Buffer.from(String(rawText || ''), 'utf8');
  }

  const preferredEnc = mapping && mapping.encoding ? mapping.encoding : 'auto';
  const { text, encoding } = decodeBuffer(buf, preferredEnc);
  const rawLines = text.split(/\r?\n/).filter(l => l.trim().length > 0);
  if (rawLines.length === 0) {
    throw new Error('Plik CSV jest pusty.');
  }

  const separator = (mapping && mapping.separator) ? mapping.separator : detectSeparator(rawLines);
  const allRows = rawLines.map(l => parseCsvLine(l, separator));
  const headerRowIdx = (mapping && mapping.header_row !== undefined && mapping.header_row !== null)
    ? Math.max(0, Math.min(allRows.length - 1, Number(mapping.header_row)))
    : detectHeaderRow(allRows);

  const headers = allRows[headerRowIdx] || [];
  const dataRows = allRows.slice(headerRowIdx + 1).filter(r => r.some(c => c && c.trim()));

  const auto = autoDetectColumns(headers);
  const activeMap = {
    separator,
    encoding,
    header_row: headerRowIdx,
    date_col: mapping && mapping.date_col !== undefined ? Number(mapping.date_col) : auto.dateCol,
    desc_cols: mapping && mapping.desc_cols !== undefined
      ? (Array.isArray(mapping.desc_cols) ? mapping.desc_cols.map(Number) : String(mapping.desc_cols).split(',').map(Number).filter(Number.isFinite))
      : auto.descCols,
    amount_col: mapping && mapping.amount_col !== undefined && mapping.amount_col !== null && mapping.amount_col !== ''
      ? Number(mapping.amount_col)
      : auto.amountCol,
    debit_col: mapping && mapping.debit_col !== undefined && mapping.debit_col !== null && mapping.debit_col !== ''
      ? Number(mapping.debit_col)
      : auto.debitCol,
    credit_col: mapping && mapping.credit_col !== undefined && mapping.credit_col !== null && mapping.credit_col !== ''
      ? Number(mapping.credit_col)
      : auto.creditCol
  };

  const categories = db.getCategories();
  const fallbackCat = categories.find(c => c.name === 'INNE') || categories[0];
  const existingHashes = db.getExistingImportHashes();
  const seenInFile = new Set();

  const transactions = [];
  for (let i = 0; i < dataRows.length; i++) {
    const r = dataRows[i];
    const date = parsePolishDate(r[activeMap.date_col]);
    if (!date) continue;

    let amount = NaN;
    if (activeMap.debit_col !== null || activeMap.credit_col !== null) {
      const deb = activeMap.debit_col !== null ? parsePolishAmount(r[activeMap.debit_col]) : NaN;
      const cre = activeMap.credit_col !== null ? parsePolishAmount(r[activeMap.credit_col]) : NaN;
      if (Number.isFinite(deb) && deb !== 0) amount = -Math.abs(deb);
      else if (Number.isFinite(cre) && cre !== 0) amount = Math.abs(cre);
    } else if (activeMap.amount_col >= 0) {
      amount = parsePolishAmount(r[activeMap.amount_col]);
    }
    if (!Number.isFinite(amount) || amount === 0) continue;

    const descParts = activeMap.desc_cols
      .map(idx => (r[idx] || '').trim())
      .filter(Boolean);
    const description = descParts.join(' · ').replace(/\s+/g, ' ').trim() || 'Transakcja bankowa';
    const isIncome = amount > 0;
    const absAmount = round2(Math.abs(amount));
    const hash = makeImportHash(date, absAmount, description);
    const isDuplicate = existingHashes.has(hash) || seenInFile.has(hash);
    seenInFile.add(hash);

    const matchedRule = isIncome ? null : db.matchRule(description);
    transactions.push({
      rowIndex: i,
      date,
      month: date.slice(0, 7),
      description,
      amount: absAmount,
      signedAmount: round2(amount),
      kind: isIncome ? 'income' : 'expense',
      category_id: matchedRule ? matchedRule.category_id : (fallbackCat ? fallbackCat.id : 1),
      category_name: matchedRule ? matchedRule.category_name : (fallbackCat ? fallbackCat.name : 'INNE'),
      is_fwn: matchedRule ? !!matchedRule.is_fwn : false,
      matched_keyword: matchedRule ? matchedRule.keyword : null,
      import_hash: hash,
      isDuplicate
    });
  }

  return {
    encoding,
    separator,
    header_row: headerRowIdx,
    headers,
    sampleRows: dataRows.slice(0, 5),
    mapping: activeMap,
    totalParsed: transactions.length,
    transactions
  };
}

module.exports = {
  previewCsv,
  decodeBuffer,
  parsePolishDate,
  parsePolishAmount
};
