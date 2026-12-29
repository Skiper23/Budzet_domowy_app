'use strict';

const crypto = require('node:crypto');

const MONTH_NAMES_PL = [
  'Styczeń', 'Luty', 'Marzec', 'Kwiecień', 'Maj', 'Czerwiec',
  'Lipiec', 'Sierpień', 'Wrzesień', 'Październik', 'Listopad', 'Grudzień'
];

function formatMonthLabel(ym) {
  if (!/^\d{4}-\d{2}$/.test(ym || '')) return ym || '';
  const [y, m] = ym.split('-').map(Number);
  return `${MONTH_NAMES_PL[m - 1] || m} ${y}`;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function normalizeDesc(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function makeImportHash(date, amount, desc) {
  const payload = `${date}|${round2(amount).toFixed(2)}|${normalizeDesc(desc).slice(0, 80)}`;
  return crypto.createHash('sha1').update(payload).digest('hex').slice(0, 20);
}

function quarterOfMonth(ym) {
  const [y, m] = ym.split('-').map(Number);
  return `${y}-Q${Math.ceil(m / 3)}`;
}

function prevMonthKey(ym) {
  const [y, m] = ym.split('-').map(Number);
  if (m === 1) return `${y - 1}-12`;
  return `${y}-${String(m - 1).padStart(2, '0')}`;
}

/**
 * Computes annualized XIRR (%) using bisection over [-95%, +500%].
 * @param {Array<{date: Date, amount: number}>} cashflows
 * @returns {number|null}
 */
function computeXirr(cashflows) {
  if (!cashflows || cashflows.length < 2) return null;
  const t0 = cashflows[0].date.getTime();
  const yearMs = 365.25 * 86400000;
  const hasPos = cashflows.some(c => c.amount > 0);
  const hasNeg = cashflows.some(c => c.amount < 0);
  if (!hasPos || !hasNeg) return null;
  const npv = (rate) => cashflows.reduce((sum, cf) => {
    const yrs = (cf.date.getTime() - t0) / yearMs;
    return sum + cf.amount / Math.pow(1 + rate, yrs);
  }, 0);
  let lo = -0.95, hi = 5.0;
  let fLo = npv(lo), fHi = npv(hi);
  if (!Number.isFinite(fLo) || !Number.isFinite(fHi) || fLo * fHi > 0) return null;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    const fMid = npv(mid);
    if (Math.abs(fMid) < 1e-4) return round2(mid * 100);
    if (fLo * fMid <= 0) { hi = mid; fHi = fMid; }
    else { lo = mid; fLo = fMid; }
  }
  return round2(((lo + hi) / 2) * 100);
}

/**
 * Computes cumulative Time-Weighted Return (%) from chronological monthly snapshots
 * using Modified Dietz sub-period returns.
 * @param {Array<{month: string, total_value: number, total_contributed: number}>} snapshots
 * @returns {{ twrPct: number|null, annualizedTwrPct: number|null }}
 */
function computeTwr(snapshots) {
  if (!Array.isArray(snapshots) || snapshots.length < 2) {
    return { twrPct: null, annualizedTwrPct: null };
  }
  const sorted = [...snapshots].sort((a, b) => String(a.month).localeCompare(String(b.month)));
  let factor = 1;
  let validPeriods = 0;
  for (let i = 1; i < sorted.length; i++) {
    const prevVal = Number(sorted[i - 1].total_value || 0);
    const curVal = Number(sorted[i].total_value || 0);
    const cf = Number(sorted[i].total_contributed || 0) - Number(sorted[i - 1].total_contributed || 0);
    const denom = prevVal + 0.5 * cf;
    if (denom <= 0) continue;
    const subReturn = (curVal - prevVal - cf) / denom;
    if (Number.isFinite(subReturn) && subReturn > -1) {
      factor *= (1 + subReturn);
      validPeriods++;
    }
  }
  if (!validPeriods) return { twrPct: null, annualizedTwrPct: null };
  const twrPct = round2((factor - 1) * 100);
  const firstYm = sorted[0].month;
  const lastYm = sorted[sorted.length - 1].month;
  let annualizedTwrPct = null;
  if (/^\d{4}-\d{2}$/.test(firstYm) && /^\d{4}-\d{2}$/.test(lastYm)) {
    const [y1, m1] = firstYm.split('-').map(Number);
    const [y2, m2] = lastYm.split('-').map(Number);
    const monthsSpan = (y2 - y1) * 12 + (m2 - m1);
    if (monthsSpan >= 1 && factor > 0) {
      annualizedTwrPct = round2((Math.pow(factor, 12 / monthsSpan) - 1) * 100);
    }
  }
  return { twrPct, annualizedTwrPct };
}

module.exports = {
  MONTH_NAMES_PL,
  formatMonthLabel,
  round2,
  normalizeDesc,
  makeImportHash,
  quarterOfMonth,
  prevMonthKey,
  computeXirr,
  computeTwr
};
