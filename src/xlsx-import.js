'use strict';

const zlib = require('node:zlib');
const { round2, makeImportHash } = require('./db');

// --- MINIMAL PURE-NODE ZIP READER ---
function readZipEntries(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  // Locate End of Central Directory (0x06054b50) from the end
  let eocdOffset = -1;
  const minOffset = Math.max(0, b.length - 65558);
  for (let i = b.length - 22; i >= minOffset; i--) {
    if (b.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Plik nie jest poprawnym archiwum .xlsx (ZIP).');

  const totalEntries = b.readUInt16LE(eocdOffset + 10);
  const cdOffset = b.readUInt32LE(eocdOffset + 16);
  const entries = new Map();

  let ptr = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (b.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = b.readUInt16LE(ptr + 10);
    const compSize = b.readUInt32LE(ptr + 20);
    const nameLen = b.readUInt16LE(ptr + 28);
    const extraLen = b.readUInt16LE(ptr + 30);
    const commentLen = b.readUInt16LE(ptr + 32);
    const localHeaderOffset = b.readUInt32LE(ptr + 42);
    const name = b.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    entries.set(name, () => {
      const lhNameLen = b.readUInt16LE(localHeaderOffset + 26);
      const lhExtraLen = b.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
      const slice = b.subarray(dataStart, dataStart + compSize);
      if (method === 0) return Buffer.from(slice);
      if (method === 8) return zlib.inflateRawSync(slice);
      throw new Error(`Nieobsługiwana metoda kompresji ZIP (${method}) dla ${name}`);
    });
  }
  return entries;
}

// --- XML HELPERS ---
function decodeXml(str) {
  return String(str || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function getAttr(tag, name) {
  const m = tag.match(new RegExp(`\\b${name}="([^"]*)"`));
  return m ? decodeXml(m[1]) : null;
}

function parseSharedStrings(xml) {
  const list = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRe.exec(xml)) !== null) {
    const inner = m[1];
    let text = '';
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tm;
    while ((tm = tRe.exec(inner)) !== null) {
      text += decodeXml(tm[1]);
    }
    list.push(text);
  }
  return list;
}

function parseWorksheetCells(xml, sharedStrings) {
  const rows = {};
  const rowRe = /<row\b[^>]*r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRe.exec(xml)) !== null) {
    const rowNum = parseInt(rm[1], 10);
    const rowContent = rm[2];
    const rowObj = {};
    // Match self-closing or paired <c ...> tags without swallowing neighboring cells
    const cellRe = /<c\b((?:"[^"]*"|[^>/])*)(\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    while ((cm = cellRe.exec(rowContent)) !== null) {
      const attrs = cm[1];
      const inner = cm[3] || '';
      const ref = getAttr(attrs, 'r');
      if (!ref) continue;
      const colMatch = ref.match(/^([A-Z]+)/);
      if (!colMatch) continue;
      const col = colMatch[1];
      const type = getAttr(attrs, 't') || '';

      const fMatch = inner.match(/<f\b[^>]*>([\s\S]*?)<\/f>/);
      const formula = fMatch ? decodeXml(fMatch[1]).trim() : null;

      let val = '';
      if (type === 'inlineStr') {
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let tm;
        while ((tm = tRe.exec(inner)) !== null) val += decodeXml(tm[1]);
      } else {
        const vMatch = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        const rawV = vMatch ? decodeXml(vMatch[1]) : '';
        if (type === 's' && rawV !== '') {
          const idx = parseInt(rawV, 10);
          val = sharedStrings[idx] !== undefined ? sharedStrings[idx] : '';
        } else {
          val = rawV;
        }
      }

      if (val !== '' || formula !== null) {
        rowObj[col] = { val, formula, type };
      }
    }
    if (Object.keys(rowObj).length > 0) rows[rowNum] = rowObj;
  }
  return rows;
}

function colToIdx(col) {
  let n = 0;
  for (let i = 0; i < col.length; i++) n = n * 26 + (col.charCodeAt(i) - 64);
  return n;
}

function idxToCol(n) {
  let s = '';
  let num = n;
  while (num > 0) {
    const r = (num - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    num = Math.floor((num - 1) / 26);
  }
  return s;
}

function addMonths(ym, delta) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function excelSerialToYm(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 30000 || n > 60000) return null;
  const epoch = Date.UTC(1899, 11, 30);
  const d = new Date(epoch + Math.round(n) * 86400000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function parseMonthFromCell(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  // Format "MM.YYYY" (e.g. "06.2026")
  let m = s.match(/^(\d{1,2})\.(\d{4})$/);
  if (m) return `${m[2]}-${m[1].padStart(2, '0')}`;
  // Format "YYYY-MM-DD" or "YYYY-MM"
  m = s.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}`;
  // Excel serial
  return excelSerialToYm(s);
}

function parseFullDateOrAssign(raw, ym, seqInMonth) {
  const s = String(raw || '').trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return s;
  const day = String(Math.min(28, Math.max(1, seqInMonth))).padStart(2, '0');
  return `${ym}-${day}`;
}

function toNumber(raw) {
  if (raw === null || raw === undefined || raw === '') return NaN;
  const s = String(raw).trim().replace(/\s+/g, '').replace(',', '.');
  const n = parseFloat(s);
  return Number.isFinite(n) ? round2(n) : NaN;
}

const CAT_SYNONYMS = {
  'zdrowie i higena': 'Zdrowie i higiena',
  'naprawy ': 'Naprawy',
  'inne / nieplanowane': 'Inne / nieplanowane'
};

function findCategory(categories, rawName) {
  const cleaned = String(rawName || '').trim();
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  const mapped = CAT_SYNONYMS[lower] || cleaned;
  return categories.find(c => c.name.toLowerCase() === mapped.toLowerCase()) || null;
}

function parseWorkbook(buf) {
  const entries = readZipEntries(buf);
  if (!entries.has('xl/workbook.xml') || !entries.has('xl/_rels/workbook.xml.rels')) {
    throw new Error('Brak struktury arkuszy XML w pliku .xlsx.');
  }

  const sst = entries.has('xl/sharedStrings.xml')
    ? parseSharedStrings(entries.get('xl/sharedStrings.xml')().toString('utf8'))
    : [];

  const relsXml = entries.get('xl/_rels/workbook.xml.rels')().toString('utf8');
  const relMap = {};
  const relRe = /<Relationship\b[^>]*\/>/g;
  let rm;
  while ((rm = relRe.exec(relsXml)) !== null) {
    const id = getAttr(rm[0], 'Id');
    const target = getAttr(rm[0], 'Target');
    if (id && target) {
      let norm = target.replace(/^\/+/, '');
      if (!norm.startsWith('xl/')) norm = 'xl/' + norm;
      relMap[id] = norm;
    }
  }

  const wbXml = entries.get('xl/workbook.xml')().toString('utf8');
  const sheets = {};
  const sheetRe = /<sheet\b[^>]*\/>/g;
  let sm;
  while ((sm = sheetRe.exec(wbXml)) !== null) {
    const name = getAttr(sm[0], 'name');
    const rid = getAttr(sm[0], 'r:id');
    const target = rid ? relMap[rid] : null;
    if (name && target && entries.has(target)) {
      sheets[name] = parseWorksheetCells(entries.get(target)().toString('utf8'), sst);
    }
  }
  return sheets;
}

function extractSumRange(formula) {
  if (!formula) return null;
  const f = formula.replace(/\$/g, '').trim();
  let m = f.match(/^SUM\(([A-Z]+)(\d+):([A-Z]+)(\d+)\)$/i);
  if (m) return { col: m[1].toUpperCase(), r1: parseInt(m[2], 10), r2: parseInt(m[4], 10) };
  m = f.match(/^SUM\(([A-Z]+)(\d+)\)$/i);
  if (m) return { col: m[1].toUpperCase(), r1: parseInt(m[2], 10), r2: parseInt(m[2], 10) };
  return null;
}

function previewXlsx(db, buf) {
  db.ensureHistoricalRules();
  const sheets = parseWorkbook(buf);
  const categories = db.getCategories();
  const fallbackCat = categories.find(c => c.name === 'INNE') || categories[0];

  // Determine start month from Stan Konta!A3 (default 2021-10)
  let baseStartYm = '2021-10';
  if (sheets['Stan Konta'] && sheets['Stan Konta'][3] && sheets['Stan Konta'][3].A) {
    const parsedStart = excelSerialToYm(sheets['Stan Konta'][3].A.val);
    if (parsedStart) baseStartYm = parsedStart;
  }

  // 1. Parse new "Wydatki" sheet
  const wydatkiItems = [];
  const wydatkiMonths = new Set();
  const wSheet = sheets['Wydatki'];
  if (wSheet) {
    const seqByMonth = {};
    const rowNums = Object.keys(wSheet).map(Number).sort((a, b) => a - b);
    for (const rn of rowNums) {
      if (rn < 2) continue;
      const r = wSheet[rn];
      const aVal = r.A ? r.A.val : '';
      const bVal = r.B ? String(r.B.val || '').trim() : '';
      const cVal = r.C ? toNumber(r.C.val) : NaN;
      const dVal = r.D ? String(r.D.val || '').trim() : '';
      const eVal = r.E ? String(r.E.val || '').trim().toUpperCase() : '';
      // Skip merged month banner rows (empty B or SUM formula in D)
      if (!bVal || !Number.isFinite(cVal) || cVal <= 0) continue;
      const ym = parseMonthFromCell(aVal);
      if (!ym) continue;

      wydatkiMonths.add(ym);
      seqByMonth[ym] = (seqByMonth[ym] || 0) + 1;
      const date = parseFullDateOrAssign(aVal, ym, seqByMonth[ym]);
      const cat = findCategory(categories, dVal) || fallbackCat;
      const isFwn = eVal === '1' || eVal === 'TRUE' || (cat && cat.group_type === 'fwn');
      wydatkiItems.push({
        month: ym,
        date,
        description: bVal,
        amount: cVal,
        category_id: cat.id,
        category_name: cat.name,
        is_fwn: !!isFwn,
        source: 'xlsx_wydatki',
        import_hash: makeImportHash(`${ym}|w`, cVal, bVal)
      });
    }
  }

  // 2. Parse legacy "Koszty" sheet by following formula graph B69..B130 -> SUM(...)
  const kosztyItems = [];
  const kosztySkippedMonths = new Set();
  const kSheet = sheets['Koszty'];
  if (kSheet) {
    const seqByMonth = {};
    const rowNums = Object.keys(kSheet).map(Number).sort((a, b) => a - b);
    for (const rn of rowNums) {
      if (rn < 69) continue;
      const bCell = kSheet[rn] && kSheet[rn].B;
      if (!bCell || !bCell.formula) continue;
      const refM = bCell.formula.replace(/\$/g, '').trim().match(/^([A-Z]+)(\d+)$/);
      if (!refM) continue;
      const sumCol = refM[1].toUpperCase();
      const sumRow = parseInt(refM[2], 10);
      const sumCell = kSheet[sumRow] && kSheet[sumRow][sumCol];
      if (!sumCell || !sumCell.formula) continue;
      const range = extractSumRange(sumCell.formula);
      if (!range) continue;

      const ym = addMonths(baseStartYm, rn - 69);
      if (wydatkiMonths.has(ym)) {
        kosztySkippedMonths.add(ym);
        continue;
      }

      const descCol = idxToCol(colToIdx(range.col) - 1);
      for (let ir = range.r1; ir <= range.r2; ir++) {
        const row = kSheet[ir];
        if (!row) continue;
        const valCell = row[range.col];
        const amt = valCell ? toNumber(valCell.val) : NaN;
        if (!Number.isFinite(amt) || amt <= 0) continue;
        const desc = (row[descCol] && String(row[descCol].val || '').trim()) || 'Wydatek (archiwum)';
        const matched = db.matchRule(desc);
        const cat = matched ? categories.find(c => c.id === matched.category_id) : fallbackCat;
        const isFwn = matched ? !!matched.is_fwn : false;
        seqByMonth[ym] = (seqByMonth[ym] || 0) + 1;
        const date = parseFullDateOrAssign('', ym, seqByMonth[ym]);

        kosztyItems.push({
          month: ym,
          date,
          description: desc,
          amount: amt,
          category_id: cat.id,
          category_name: cat.name,
          is_fwn: isFwn,
          source: 'xlsx_koszty',
          import_hash: makeImportHash(`${ym}|k${ir}`, amt, desc)
        });
      }
    }
  }

  // 3. Parse "Przychody" sheet by following formula graph B3..B70 -> SUM(...)
  const przychodyItems = [];
  const pSheet = sheets['Przychody'];
  if (pSheet) {
    const seqByMonth = {};
    const rowNums = Object.keys(pSheet).map(Number).sort((a, b) => a - b);
    for (const rn of rowNums) {
      if (rn < 3) continue;
      const bCell = pSheet[rn] && pSheet[rn].B;
      if (!bCell || !bCell.formula) continue;
      const range = extractSumRange(bCell.formula);
      if (!range) continue;

      const ym = addMonths(baseStartYm, rn - 3);
      const descCol = idxToCol(colToIdx(range.col) - 1);
      for (let ir = range.r1; ir <= range.r2; ir++) {
        const row = pSheet[ir];
        if (!row) continue;
        const amt = row[range.col] ? toNumber(row[range.col].val) : NaN;
        if (!Number.isFinite(amt) || amt <= 0) continue;
        const src = (row[descCol] && String(row[descCol].val || '').trim()) || 'Przychód';
        seqByMonth[ym] = (seqByMonth[ym] || 0) + 1;
        const date = parseFullDateOrAssign('', ym, seqByMonth[ym]);
        przychodyItems.push({
          month: ym,
          date,
          source: src,
          amount: amt,
          import_hash: makeImportHash(`${ym}|p${ir}`, amt, src)
        });
      }
    }
  }

  // 4. Parse asset classes from "Stan Konta"
  const assetItems = [];
  const sSheet = sheets['Stan Konta'];
  if (sSheet) {
    const palette = ['#10b981', '#f59e0b', '#3b82f6', '#8b5cf6', '#06b6d4', '#ec4899'];
    let headerRow = -1;
    let nameCol = null;
    for (const rnStr of Object.keys(sSheet)) {
      const rn = Number(rnStr);
      for (const col of Object.keys(sSheet[rn])) {
        if (String(sSheet[rn][col].val || '').trim().toLowerCase() === 'klasa aktywów') {
          headerRow = rn;
          nameCol = col;
          break;
        }
      }
      if (headerRow > 0) break;
    }
    if (headerRow > 0 && nameCol) {
      const cIdx = colToIdx(nameCol);
      for (let rn = headerRow + 1; rn <= headerRow + 20; rn++) {
        const row = sSheet[rn];
        if (!row || !row[nameCol]) break;
        const name = String(row[nameCol].val || '').trim();
        if (!name || name.toLowerCase() === 'razem') break;
        const ct = toNumber(row[idxToCol(cIdx + 1)]?.val);
        const cq = toNumber(row[idxToCol(cIdx + 2)]?.val);
        const cv = toNumber(row[idxToCol(cIdx + 3)]?.val);
        const twRaw = toNumber(row[idxToCol(cIdx + 6)]?.val);
        const tw = Number.isFinite(twRaw) ? (twRaw <= 1.01 ? round2(twRaw * 100) : round2(twRaw)) : 0;
        assetItems.push({
          name,
          color: palette[assetItems.length % palette.length],
          contributed_total: Number.isFinite(ct) ? ct : 0,
          contributed_quarter: Number.isFinite(cq) ? cq : 0,
          current_value: Number.isFinite(cv) ? cv : 0,
          target_weight: tw
        });
      }
    }
  }

  const allMonths = (arr) => {
    const ms = [...new Set(arr.map(x => x.month))].sort();
    return ms.length ? { monthsCount: ms.length, from: ms[0], to: ms[ms.length - 1] } : { monthsCount: 0, from: null, to: null };
  };

  return {
    sheetsFound: Object.keys(sheets),
    summary: {
      wydatki: { count: wydatkiItems.length, ...allMonths(wydatkiItems), total: round2(wydatkiItems.reduce((s, x) => s + x.amount, 0)) },
      koszty: {
        count: kosztyItems.length,
        ...allMonths(kosztyItems),
        skippedOverlapMonths: Array.from(kosztySkippedMonths),
        total: round2(kosztyItems.reduce((s, x) => s + x.amount, 0))
      },
      przychody: { count: przychodyItems.length, ...allMonths(przychodyItems), total: round2(przychodyItems.reduce((s, x) => s + x.amount, 0)) },
      assets: { count: assetItems.length, items: assetItems }
    },
    samples: {
      wydatki: wydatkiItems.slice(0, 5),
      koszty: kosztyItems.slice(-5),
      przychody: przychodyItems.slice(-5)
    },
    data: { wydatkiItems, kosztyItems, przychodyItems, assetItems }
  };
}

function importXlsxData(db, parsed, opts = {}) {
  const {
    importWydatki = true,
    importKoszty = true,
    importPrzychody = true,
    importAssets = false,
    clearDemoFirst = false
  } = opts;

  return db.runInTransaction(() => {
    if (clearDemoFirst) {
      db.resetDemoData();
    }
    const existingHashes = db.getExistingImportHashes();
    let addedWydatki = 0;
    let addedKoszty = 0;
    let addedPrzychody = 0;
    let skippedDuplicates = 0;

    if (importWydatki) {
      for (const e of parsed.data.wydatkiItems) {
        if (existingHashes.has(e.import_hash)) { skippedDuplicates++; continue; }
        db.addExpense(e);
        existingHashes.add(e.import_hash);
        addedWydatki++;
      }
    }

    if (importKoszty) {
      for (const e of parsed.data.kosztyItems) {
        if (existingHashes.has(e.import_hash)) { skippedDuplicates++; continue; }
        db.addExpense(e);
        existingHashes.add(e.import_hash);
        addedKoszty++;
      }
    }

    if (importPrzychody) {
      for (const inc of parsed.data.przychodyItems) {
        if (existingHashes.has(inc.import_hash)) { skippedDuplicates++; continue; }
        db.addIncome(inc);
        existingHashes.add(inc.import_hash);
        addedPrzychody++;
      }
    }

    let replacedAssets = 0;
    if (importAssets && parsed.data.assetItems.length > 0) {
      db.db.exec('DELETE FROM investment_assets;');
      parsed.data.assetItems.forEach((a, idx) => {
        db.db.prepare(`
          INSERT INTO investment_assets (name, color, contributed_total, contributed_quarter, current_value, target_weight, sort_order)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(a.name, a.color, a.contributed_total, a.contributed_quarter, a.current_value, a.target_weight, idx + 1);
        replacedAssets++;
      });
    }

    // Ensure month_settings exist for imported months
    const allImportedMonths = new Set();
    if (importWydatki) parsed.data.wydatkiItems.forEach(x => allImportedMonths.add(x.month));
    if (importKoszty) parsed.data.kosztyItems.forEach(x => allImportedMonths.add(x.month));
    if (importPrzychody) parsed.data.przychodyItems.forEach(x => allImportedMonths.add(x.month));
    Array.from(allImportedMonths).sort().forEach(m => db.ensureMonthSettings(m));

    db.setMeta('demo_data', '0');

    return {
      addedWydatki,
      addedKoszty,
      addedPrzychody,
      skippedDuplicates,
      replacedAssets,
      latestMonth: Array.from(allImportedMonths).sort().pop() || null
    };
  });
}

module.exports = { previewXlsx, importXlsxData };
