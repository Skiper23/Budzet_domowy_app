'use strict';

const zlib = require('node:zlib');

// --- CRC32 (IEEE 802.3) ---
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

// --- Minimal ZIP Writer (DEFLATE) ---
function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const crc = crc32(dataBuf);
    const compressed = zlib.deflateRawSync(dataBuf, { level: 6 });

    // Local file header (30 bytes + name)
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);        // version needed
    lh.writeUInt16LE(0x0800, 6);    // UTF-8 flag
    lh.writeUInt16LE(8, 8);         // deflate
    lh.writeUInt16LE(0, 10);        // mod time
    lh.writeUInt16LE(0x5821, 12);   // mod date
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compressed.length, 18);
    lh.writeUInt32LE(dataBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);        // extra length
    localParts.push(lh, nameBuf, compressed);

    // Central directory header (46 bytes + name)
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);        // version made by
    ch.writeUInt16LE(20, 6);        // version needed
    ch.writeUInt16LE(0x0800, 8);    // UTF-8 flag
    ch.writeUInt16LE(8, 10);        // deflate
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0x5821, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(compressed.length, 20);
    ch.writeUInt32LE(dataBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

// --- XML Helpers ---
function xmlEsc(str) {
  return String(str === null || str === undefined ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colLetter(colIdx0) {
  let s = '';
  let n = colIdx0 + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function cellRef(r1, c0) {
  return `${colLetter(c0)}${r1}`;
}

// Cell builders using inlineStr (zero sharedStrings index errors)
// Styles index:
// 0 = normal, 1 = header (bold, blue tint), 2 = currency (#,##0.00 "zł"),
// 3 = currency bold, 4 = percent (0.0%), 5 = bold label, 6 = total row currency (bold, gray fill)
// 7 = total row label (bold, gray fill), 8 = section title (bold, larger)
function cText(r, c, val, style = 0) {
  return `<c r="${cellRef(r, c)}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(val)}</t></is></c>`;
}
function cNum(r, c, val, style = 2) {
  const num = Number.isFinite(Number(val)) ? Number(val) : 0;
  return `<c r="${cellRef(r, c)}" s="${style}"><v>${num}</v></c>`;
}
function cFormula(r, c, formula, cachedVal = null, style = 2) {
  const v = cachedVal !== null && Number.isFinite(Number(cachedVal)) ? `<v>${Number(cachedVal)}</v>` : '';
  return `<c r="${cellRef(r, c)}" s="${style}"><f>${xmlEsc(formula)}</f>${v}</c>`;
}
function cFormulaStr(r, c, formula, cachedStr = '', style = 0) {
  return `<c r="${cellRef(r, c)}" s="${style}" t="str"><f>${xmlEsc(formula)}</f><v>${xmlEsc(cachedStr)}</v></c>`;
}

function buildWorksheetXml({ rows, colWidths, freezeTop = true }) {
  const colsXml = colWidths.map((w, i) =>
    `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`
  ).join('');
  const paneXml = freezeTop
    ? `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
    : `<sheetViews><sheetView workbookViewId="0"/></sheetViews>`;

  const sheetData = rows.map(row => `<row r="${row.r}">${row.cells.join('')}</row>`).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
${paneXml}
<cols>${colsXml}</cols>
<sheetData>${sheetData}</sheetData>
</worksheet>`;
}

function buildStylesXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="2">
    <numFmt numFmtId="164" formatCode="#,##0.00 &quot;zł&quot;"/>
    <numFmt numFmtId="165" formatCode="0.0%"/>
  </numFmts>
  <fonts count="3">
    <font><sz val="10"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><name val="Calibri"/></font>
    <font><b/><sz val="12"/><name val="Calibri"/></font>
  </fonts>
  <fills count="4">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFE2E8F0"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFDBEAFE"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left/><right/>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="9">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="164" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>
    <xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
    <xf numFmtId="164" fontId="1" fillId="2" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>
  </cellXfs>
</styleSheet>`;
}

function generateBudgetXlsx(db, activeMonth) {
  const allExpenses = db.getAllExpenses();
  const allIncomes = db.getAllIncomes();
  const summary = db.computeMonthSummary(activeMonth);
  const inv = db.getInvestmentsData(0, 'buy_only');
  const accounts = db.getAccounts();

  // Sheet 1: Wydatki
  const expRows = [{
    r: 1,
    cells: [
      cText(1, 0, 'Miesiąc', 1),
      cText(1, 1, 'Data', 1),
      cText(1, 2, 'Uzasadnienie', 1),
      cText(1, 3, 'Kwota', 1),
      cText(1, 4, 'Kategoria', 1),
      cText(1, 5, 'FWN', 1),
      cText(1, 6, 'Grupa podziału', 1)
    ]
  }];
  allExpenses.forEach((e, idx) => {
    const r = idx + 2;
    expRows.push({
      r,
      cells: [
        cText(r, 0, e.month),
        cText(r, 1, e.date),
        cText(r, 2, e.description),
        cNum(r, 3, e.amount, 2),
        cText(r, 4, e.category_name),
        cText(r, 5, e.is_fwn ? 'TAK' : 'NIE'),
        cText(r, 6, e.split_group_id || '')
      ]
    });
  });
  const expLastRow = Math.max(2, allExpenses.length + 1);
  if (allExpenses.length > 0) {
    const totR = expLastRow + 1;
    expRows.push({
      r: totR,
      cells: [
        cText(totR, 0, 'SUMA', 7),
        cText(totR, 1, '', 7),
        cText(totR, 2, `${allExpenses.length} wpisów`, 7),
        cFormula(totR, 3, `SUM(D2:D${expLastRow})`, allExpenses.reduce((s, e) => s + e.amount, 0), 6),
        cText(totR, 4, '', 7),
        cText(totR, 5, '', 7),
        cText(totR, 6, '', 7)
      ]
    });
  }

  // Sheet 2: Przychody
  const incRows = [{
    r: 1,
    cells: [
      cText(1, 0, 'Miesiąc', 1),
      cText(1, 1, 'Data', 1),
      cText(1, 2, 'Źródło', 1),
      cText(1, 3, 'Kwota', 1)
    ]
  }];
  allIncomes.forEach((inc, idx) => {
    const r = idx + 2;
    incRows.push({
      r,
      cells: [
        cText(r, 0, inc.month),
        cText(r, 1, inc.date),
        cText(r, 2, inc.source),
        cNum(r, 3, inc.amount, 2)
      ]
    });
  });
  const incLastRow = Math.max(2, allIncomes.length + 1);
  if (allIncomes.length > 0) {
    const totR = incLastRow + 1;
    incRows.push({
      r: totR,
      cells: [
        cText(totR, 0, 'SUMA', 7),
        cText(totR, 1, '', 7),
        cText(totR, 2, `${allIncomes.length} wpisów`, 7),
        cFormula(totR, 3, `SUM(D2:D${incLastRow})`, allIncomes.reduce((s, i) => s + i.amount, 0), 6)
      ]
    });
  }

  // Sheet 3: Budżet (for activeMonth with live SUMIFS formulas!)
  const bRows = [];
  bRows.push({ r: 1, cells: [cText(1, 0, `Budżet miesięczny — ${summary.label}`, 8), cText(1, 1, activeMonth, 5)] });
  bRows.push({
    r: 3,
    cells: [
      cText(3, 0, 'Kategoria', 1),
      cText(3, 1, 'Plan/mies.', 1),
      cText(3, 2, 'Wykonanie / Odpis', 1),
      cText(3, 3, 'Pozostało', 1),
      cText(3, 4, '% wykonania', 1)
    ]
  });

  let br = 4;
  const firstPlanRow = br;
  summary.planRows.forEach(pr => {
    const formulaSpent = `SUMIFS(Wydatki!$D$2:$D$${expLastRow},Wydatki!$A$2:$A$${expLastRow},$B$1,Wydatki!$E$2:$E$${expLastRow},A${br},Wydatki!$F$2:$F$${expLastRow},"NIE")`;
    bRows.push({
      r: br,
      cells: [
        cText(br, 0, pr.name),
        cNum(br, 1, pr.plan, 2),
        cFormula(br, 2, formulaSpent, pr.spent, 2),
        cFormula(br, 3, `B${br}-C${br}`, pr.remaining, 2),
        cFormula(br, 4, `IF(B${br}>0,C${br}/B${br},0)`, pr.plan > 0 ? pr.spent / pr.plan : 0, 4)
      ]
    });
    br++;
  });

  // FWN planned reserve row
  const fwnPlanRow = br;
  bRows.push({
    r: br,
    cells: [
      cText(br, 0, 'FWN', 5),
      cNum(br, 1, summary.fwnPlanMonthly, 2),
      cFormula(br, 2, `B${br}`, summary.fwnPlanMonthly, 2),
      cFormula(br, 3, `B${br}-C${br}`, 0, 2),
      cFormula(br, 4, `IF(B${br}>0,C${br}/B${br},0)`, 1, 4)
    ]
  });
  br++;

  // Total plan row
  const planTotalRow = br;
  bRows.push({
    r: br,
    cells: [
      cText(br, 0, 'PLAN MIESIĘCZNY', 7),
      cFormula(br, 1, `SUM(B${firstPlanRow}:B${fwnPlanRow})`, summary.totalMonthlyPlan, 6),
      cFormula(br, 2, `SUM(C${firstPlanRow}:C${fwnPlanRow})`, summary.totalExpensesWithFwnReserve, 6),
      cFormula(br, 3, `B${br}-C${br}`, summary.totalMonthlyPlan - summary.totalExpensesWithFwnReserve, 6),
      cFormula(br, 4, `IF(B${br}>0,C${br}/B${br},0)`, summary.totalMonthlyPlan > 0 ? summary.totalExpensesWithFwnReserve / summary.totalMonthlyPlan : 0, 4)
    ]
  });
  br += 2;

  // Key summary indicators
  bRows.push({ r: br, cells: [cText(br, 0, 'Podsumowanie i FWN', 1), cText(br, 1, 'Wartość', 1)] });
  br++;
  const rSumExp = br;
  bRows.push({ r: br, cells: [cText(br, 0, 'SUMA WYDATKÓW', 5), cFormula(br, 1, `C${planTotalRow}`, summary.totalExpensesWithFwnReserve, 3)] }); br++;
  const rStart = br;
  bRows.push({ r: br, cells: [cText(br, 0, 'SALDO STARTOWE'), cNum(br, 1, summary.settings.start_balance, 2)] }); br++;
  const rIncome = br;
  const incFormula = `SUMIFS(Przychody!$D$2:$D$${incLastRow},Przychody!$A$2:$A$${incLastRow},$B$1)`;
  bRows.push({ r: br, cells: [cText(br, 0, 'PRZYCHÓD', 5), cFormula(br, 1, incFormula, summary.incomeTotal, 3)] }); br++;
  const rDiff = br;
  bRows.push({ r: br, cells: [cText(br, 0, 'RÓŻNICA', 7), cFormula(br, 1, `B${rIncome}-B${rSumExp}`, summary.diff, 6)] }); br++;
  const rFwnSpent = br;
  const fwnSpentFormula = `SUMIFS(Wydatki!$D$2:$D$${expLastRow},Wydatki!$A$2:$A$${expLastRow},$B$1,Wydatki!$F$2:$F$${expLastRow},"TAK")`;
  bRows.push({ r: br, cells: [cText(br, 0, 'WYDATKI Z FWN (w miesiącu)'), cFormula(br, 1, fwnSpentFormula, summary.fwnActualSpent, 2)] }); br++;
  const rFwnPrev = br;
  bRows.push({ r: br, cells: [cText(br, 0, 'FWN (poprzedni miesiąc)'), cNum(br, 1, summary.settings.prev_fwn_balance, 2)] }); br++;
  const rFwnSaldo = br;
  bRows.push({ r: br, cells: [cText(br, 0, 'SALDO FWN', 5), cFormula(br, 1, `B${rFwnPrev}-B${rFwnSpent}`, summary.fwnSaldoAfterSpend, 3)] }); br++;
  const rSplitPct = br;
  bRows.push({ r: br, cells: [cText(br, 0, 'Procent nadwyżki dla FWN'), cNum(br, 1, summary.surplusFwnPct / 100, 4)] }); br++;
  const rSurplusFwn = br;
  bRows.push({ r: br, cells: [cText(br, 0, 'NADWYŻKA FWN'), cFormula(br, 1, `IF(B${rDiff}>0,B${rDiff}*B${rSplitPct},0)`, summary.surplusFwn, 2)] }); br++;
  const rSurplusInv = br;
  bRows.push({ r: br, cells: [cText(br, 0, 'NADWYŻKA INWESTYCJE'), cFormula(br, 1, `IF(B${rDiff}>0,B${rDiff}-B${rSurplusFwn},0)`, summary.surplusInv, 2)] }); br++;
  const rFwnDeposit = br;
  bRows.push({ r: br, cells: [cText(br, 0, 'WPŁATA DO FWN (z nadwyżką)', 5), cFormula(br, 1, `B${fwnPlanRow}+B${rSurplusFwn}`, summary.fwnDepositTotal, 3)] }); br++;
  bRows.push({ r: br, cells: [cText(br, 0, 'ZAINWESTOWANA NADWYŻKA', 5), cFormula(br, 1, `B${rSurplusInv}`, summary.surplusInv, 3)] }); br++;
  bRows.push({ r: br, cells: [cText(br, 0, 'FWN (następny miesiąc)', 7), cFormula(br, 1, `B${rFwnSaldo}+B${rFwnDeposit}`, summary.fwnNextMonth, 6)] });

  const planHistory = db.getBudgetPlanHistory ? db.getBudgetPlanHistory() : [];
  if (planHistory.length > 0) {
    br += 2;
    bRows.push({ r: br, cells: [cText(br, 0, 'Historia zmian norm budżetu', 8)] }); br++;
    bRows.push({
      r: br,
      cells: [
        cText(br, 0, 'Data zmiany', 1),
        cText(br, 1, 'Od miesiąca', 1),
        cText(br, 2, 'Kategoria', 1),
        cText(br, 3, 'Poprzednia norma', 1),
        cText(br, 4, 'Nowa norma', 1),
        cText(br, 5, 'Plan łączny po zmianie', 1),
        cText(br, 6, 'Powód', 1)
      ]
    }); br++;
    planHistory.forEach(h => {
      bRows.push({
        r: br,
        cells: [
          cText(br, 0, String(h.changed_at || '').slice(0, 16)),
          cText(br, 1, h.effective_month),
          cText(br, 2, h.category_name),
          cNum(br, 3, h.old_plan, 2),
          cNum(br, 4, h.new_plan, 2),
          cNum(br, 5, h.total_plan_after, 2),
          cText(br, 6, h.reason || '')
        ]
      });
      br++;
    });
  }

  // Sheet 4: Inwestycje
  const iRows = [{
    r: 1,
    cells: [
      cText(1, 0, 'Klasa aktywów', 1),
      cText(1, 1, 'Wkład w aktywo od początku', 1),
      cText(1, 2, 'Wkład w aktywo w danym kwartale', 1),
      cText(1, 3, 'Wartość po wpłacie', 1),
      cText(1, 4, 'Stopa zwrotu', 1),
      cText(1, 5, 'Waga po wpłacie', 1),
      cText(1, 6, 'Waga docelowa', 1),
      cText(1, 7, 'Odchylenie wagi', 1),
      cText(1, 8, 'Kwota transakcji do przeprowadzenia', 1),
      cText(1, 9, 'Działanie', 1)
    ]
  }];
  const invStartRow = 2;
  const invEndRow = Math.max(2, inv.assets.length + 1);
  const invTotRow = invEndRow + 1;
  inv.assets.forEach((a, idx) => {
    const r = idx + 2;
    iRows.push({
      r,
      cells: [
        cText(r, 0, a.name),
        cNum(r, 1, a.contributed_total, 2),
        cNum(r, 2, a.contributed_quarter, 2),
        cNum(r, 3, a.value_after, 2),
        cFormula(r, 4, `IF(B${r}>0,(D${r}-B${r})/B${r},0)`, a.return_pct / 100, 4),
        cFormula(r, 5, `IF($D$${invTotRow}>0,D${r}/$D$${invTotRow},0)`, a.weight_after / 100, 4),
        cNum(r, 6, a.target_weight / 100, 4),
        cFormula(r, 7, `F${r}-G${r}`, a.weight_deviation / 100, 4),
        cNum(r, 8, a.trade_amount, 2),
        cFormulaStr(r, 9, `IF(I${r}>0.5,"KUP",IF(I${r}<-0.5,"SPRZEDAJ","TRZYMAJ"))`, a.action)
      ]
    });
  });
  if (inv.assets.length > 0) {
    iRows.push({
      r: invTotRow,
      cells: [
        cText(invTotRow, 0, 'RAZEM PORTFEL', 7),
        cFormula(invTotRow, 1, `SUM(B${invStartRow}:B${invEndRow})`, inv.totals.contributed_total, 6),
        cFormula(invTotRow, 2, `SUM(C${invStartRow}:C${invEndRow})`, inv.totals.contributed_quarter, 6),
        cFormula(invTotRow, 3, `SUM(D${invStartRow}:D${invEndRow})`, inv.totals.value_after, 6),
        cFormula(invTotRow, 4, `IF(B${invTotRow}>0,(D${invTotRow}-B${invTotRow})/B${invTotRow},0)`, inv.totals.return_pct / 100, 4),
        cFormula(invTotRow, 5, `SUM(F${invStartRow}:F${invEndRow})`, 1, 4),
        cFormula(invTotRow, 6, `SUM(G${invStartRow}:G${invEndRow})`, inv.totals.target_weight / 100, 4),
        cText(invTotRow, 7, '', 7),
        cFormula(invTotRow, 8, `SUM(I${invStartRow}:I${invEndRow})`, 0, 6),
        cText(invTotRow, 9, '', 7)
      ]
    });
  }

  // Snapshots table below
  let sr = invTotRow + 3;
  iRows.push({ r: sr, cells: [cText(sr, 0, 'Historia wartości i zysków', 8)] }); sr++;
  iRows.push({
    r: sr,
    cells: [
      cText(sr, 0, 'Miesiąc', 1),
      cText(sr, 1, 'Wartość portfela', 1),
      cText(sr, 2, 'Łączny wkład', 1),
      cText(sr, 3, 'Zysk od początku', 1),
      cText(sr, 4, 'Zysk w miesiącu', 1),
      cText(sr, 5, 'Notatka', 1)
    ]
  }); sr++;
  inv.snapshots.forEach(s => {
    iRows.push({
      r: sr,
      cells: [
        cText(sr, 0, s.month),
        cNum(sr, 1, s.total_value, 2),
        cNum(sr, 2, s.total_contributed, 2),
        cFormula(sr, 3, `B${sr}-C${sr}`, s.profit_total, 2),
        cNum(sr, 4, s.month_profit, 2),
        cText(sr, 5, s.note || '')
      ]
    });
    sr++;
  });

  // Sheet 5: Stan Konta
  const aRows = [{
    r: 1,
    cells: [
      cText(1, 0, 'Konto / Lokata', 1),
      cText(1, 1, 'Saldo', 1),
      cText(1, 2, 'Oprocentowanie roczne', 1),
      cText(1, 3, 'Odsetki roczne (brutto)', 1),
      cText(1, 4, 'Odsetki roczne (netto -19%)', 1),
      cText(1, 5, 'Opis', 1)
    ]
  }];
  accounts.forEach((a, idx) => {
    const r = idx + 2;
    aRows.push({
      r,
      cells: [
        cText(r, 0, a.name),
        cNum(r, 1, a.balance, 2),
        cNum(r, 2, a.annual_rate / 100, 4),
        cFormula(r, 3, `B${r}*C${r}`, a.annual_interest_gross, 2),
        cFormula(r, 4, `D${r}*0.81`, a.annual_interest_net, 2),
        cText(r, 5, a.note || '')
      ]
    });
  });
  const accEnd = Math.max(2, accounts.length + 1);
  if (accounts.length > 0) {
    const tr = accEnd + 1;
    aRows.push({
      r: tr,
      cells: [
        cText(tr, 0, 'RAZEM KONTA', 7),
        cFormula(tr, 1, `SUM(B2:B${accEnd})`, accounts.reduce((s, a) => s + a.balance, 0), 6),
        cText(tr, 2, '', 7),
        cFormula(tr, 3, `SUM(D2:D${accEnd})`, accounts.reduce((s, a) => s + a.annual_interest_gross, 0), 6),
        cFormula(tr, 4, `SUM(E2:E${accEnd})`, accounts.reduce((s, a) => s + a.annual_interest_net, 0), 6),
        cText(tr, 5, '', 7)
      ]
    });
  }

  const sheets = [
    { name: 'Wydatki', xml: buildWorksheetXml({ rows: expRows, colWidths: [11, 12, 36, 15, 24, 8, 22] }) },
    { name: 'Przychody', xml: buildWorksheetXml({ rows: incRows, colWidths: [11, 12, 32, 16] }) },
    { name: 'Budżet', xml: buildWorksheetXml({ rows: bRows, colWidths: [32, 16, 22, 16, 16, 20, 30], freezeTop: false }) },
    { name: 'Inwestycje', xml: buildWorksheetXml({ rows: iRows, colWidths: [28, 18, 18, 18, 13, 14, 14, 14, 20, 12] }) },
    { name: 'Stan Konta', xml: buildWorksheetXml({ rows: aRows, colWidths: [28, 16, 18, 18, 20, 34] }) }
  ];

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  ${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('\n  ')}
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    ${sheets.map((s, i) => `<sheet name="${xmlEsc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('\n    ')}
  </sheets>
</workbook>`;

  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('\n  ')}
  <Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const zipEntries = [
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRels },
    { name: 'xl/styles.xml', data: buildStylesXml() },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: s.xml }))
  ];

  return buildZip(zipEntries);
}

module.exports = { generateBudgetXlsx };
