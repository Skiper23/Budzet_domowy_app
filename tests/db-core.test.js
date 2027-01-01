'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { BudgetDB } = require('../src/db');

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budzet-test-'));
  const dbPath = path.join(dir, 'test.db');
  const db = new BudgetDB(dbPath);
  return {
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('BudgetDB seeds demo data and computes month summary & FWN', () => {
  const { db, cleanup } = makeTempDb();
  try {
    assert.equal(db.getMeta('demo_data'), '1');
    const summary = db.computeMonthSummary('2026-06');
    assert.equal(summary.month, '2026-06');
    assert.ok(summary.incomeTotal > 0);
    assert.ok(summary.regularWithInv > 0);
    assert.ok(summary.fwnActualSpent > 0);
    assert.ok(!summary.planRows.some(r => r.name === 'INWESTYCJE'));
    assert.equal(summary.fwnTransferNetIfPaidFromRor, Math.round((summary.fwnDepositTotal - summary.fwnActualSpent) * 100) / 100);
    assert.equal(summary.fwnNextMonthActual, summary.fwnSaldoAfterSpend);
    assert.equal(summary.fwnNextMonthProjected, Math.round((summary.fwnSaldoAfterSpend + summary.fwnDepositTotal) * 100) / 100);

    // FWN ceiling (>150% of annual plan) triggers excess-to-cushion suggestion
    db.updateMonthSettings('2026-06', { prev_fwn_balance: 25000, fwn_plan_monthly: 1000 });
    const highFwn = db.computeMonthSummary('2026-06');
    assert.ok(highFwn.fwnAnnualRatioPct >= 150);
    assert.ok(highFwn.fwnExcessToCushion > 0);
  } finally {
    cleanup();
  }
});

test('BudgetDB recordAssetReadings updates valuation and auto-increments contributions', () => {
  const { db, cleanup } = makeTempDb();
  try {
    const asset = db.getInvestmentsData().assets[0];
    const beforeTotal = asset.contributed_total;
    const beforeQ = asset.contributed_quarter;
    db.recordAssetReadings({
      date: '2026-12-31',
      readings: [{ asset_id: asset.id, deposit: 500, current_value: asset.current_value + 750 }],
      saveSnapshotMonth: '2026-12'
    });
    const after = db.getInvestmentsData().assets.find(a => a.id === asset.id);
    assert.equal(after.contributed_total, Math.round((beforeTotal + 500) * 100) / 100);
    assert.equal(after.contributed_quarter, Math.round((beforeQ + 500) * 100) / 100);
  } finally {
    cleanup();
  }
});

test('BudgetDB getInvestmentsData computes rebalancing and Belka exemption', () => {
  const { db, cleanup } = makeTempDb();
  try {
    const inv = db.getInvestmentsData(1000, 'buy_only', 'all');
    assert.equal(inv.deposit, 1000);
    assert.ok(inv.assets.length > 0);
    const totalBuy = inv.assets.reduce((s, a) => s + a.trade_amount, 0);
    assert.ok(Math.abs(totalBuy - 1000) < 0.05);
    assert.ok(inv.taxOptimization);
    assert.ok(inv.taxOptimization.ikeRemaining > 0);

    // Target new deposits only to IKE while keeping all accounts in total portfolio value
    db.addAsset({ name: 'ETF IKE Test', color: '#10b981', contributed_total: 1000, current_value: 1000, target_weight: 20, account_wrapper: 'ike' });
    const invIke = db.getInvestmentsData(1000, 'buy_only', 'all', 'ike');
    const nonIkeBuys = invIke.assets.filter(a => a.account_wrapper !== 'ike').reduce((s, a) => s + a.trade_amount, 0);
    const ikeBuys = invIke.assets.filter(a => a.account_wrapper === 'ike').reduce((s, a) => s + a.trade_amount, 0);
    assert.equal(nonIkeBuys, 0);
    assert.ok(Math.abs(ikeBuys - 1000) < 0.05);

    // Multi-target deposit ('ike,oki') excludes standard & ikze
    db.addAsset({ name: 'ETF OKI Multi', color: '#2563eb', contributed_total: 500, current_value: 500, target_weight: 20, account_wrapper: 'oki' });
    const invMulti = db.getInvestmentsData(1000, 'buy_only', 'all', 'ike,oki');
    const stdBuys = invMulti.assets.filter(a => a.account_wrapper === 'standard').reduce((s, a) => s + a.trade_amount, 0);
    const multiBuys = invMulti.assets.filter(a => a.account_wrapper === 'ike' || a.account_wrapper === 'oki').reduce((s, a) => s + a.trade_amount, 0);
    assert.equal(stdBuys, 0);
    assert.ok(Math.abs(multiBuys - 1000) < 0.05);

    // Statutory OKI 100k total / 25k savings sub-limit / 0.85% asset tax on excess
    db.addAsset({ name: 'EDO na OKI', color: '#15803d', contributed_total: 30000, current_value: 30000, target_weight: 0, account_wrapper: 'oki', asset_kind: 'bonds_treasury' });
    db.addAsset({ name: 'ETF PL na OKI', color: '#1e3a5f', contributed_total: 60000, current_value: 60000, target_weight: 0, account_wrapper: 'oki', asset_kind: 'etf_pl', pl_share_pct: 80 });
    db.addAsset({ name: 'ETF USA na OKI', color: '#64748b', contributed_total: 10000, current_value: 10000, target_weight: 0, account_wrapper: 'oki', asset_kind: 'equity_foreign' });
    const invOki = db.getInvestmentsData(0, 'buy_only', 'all');
    assert.equal(invOki.limits.oki.savingsUsed, 30000);
    assert.equal(invOki.limits.oki.excessValue, 5000); // 30k - 25k savings sub-limit
    assert.equal(invOki.limits.oki.estimatedAnnualAssetTax, 42.5); // 5000 * 0.85%
    assert.equal(invOki.limits.oki.nonQualifyingValue, 10000);

    // Strategy analysis adapts to horizon targets & tax priority
    const strat = db.getStrategyAnalysis(invOki, db.getFortressMetrics());
    assert.ok(Array.isArray(strat.narrativeLines) && strat.narrativeLines.length >= 2);
    assert.ok(['ike', 'ikze', 'oki', 'standard'].includes(strat.recommendedWrapper));
  } finally {
    cleanup();
  }
});

test('BudgetDB getBudgetAnomalies detects category spikes vs 6m average', () => {
  const { db, cleanup } = makeTempDb();
  try {
    const jedzenie = db.getCategories().find(c => c.name === 'JEDZENIE');
    db.addExpense({ month: '2026-07', date: '2026-07-10', description: 'Wielkie zakupy', amount: 1200, category_id: jedzenie.id, is_fwn: false });
    const anomalies = db.getBudgetAnomalies('2026-07');
    assert.ok(anomalies.some(a => a.category_name === 'JEDZENIE' && a.diffPct >= 25));
  } finally {
    cleanup();
  }
});

test('BudgetDB stores monthly CPI readings and computes real_value on snapshots', () => {
  const { db, cleanup } = makeTempDb();
  try {
    const seeded = db.getMonthlyInflation();
    assert.equal(seeded.length, 62);
    assert.equal(seeded[0].month, '2026-11');
    assert.equal(seeded[0].cpi_yoy_pct, 3.1);
    assert.equal(seeded[seeded.length - 1].month, '2021-10');
    assert.equal(seeded[seeded.length - 1].cpi_yoy_pct, 6.8);

    const bulkRes = db.bulkUpsertMonthlyInflation({ startMonth: '2026-12', rawText: '103,5\n104,2' });
    assert.equal(bulkRes.imported, 2);
    const rows = db.getMonthlyInflation();
    assert.equal(rows.length, 64);
    assert.equal(rows.find(r => r.month === '2026-12').cpi_yoy_pct, 3.5);
    assert.equal(rows.find(r => r.month === '2027-01').cpi_yoy_pct, 4.2);

    const inv = db.getInvestmentsData();
    assert.ok(inv.snapshots.length >= 2);
    assert.ok(inv.snapshots[inv.snapshots.length - 1].real_value < inv.snapshots[inv.snapshots.length - 1].total_value);
  } finally {
    cleanup();
  }
});

test('BudgetDB supports user PINs and couple 50/50 + proportional settlement', () => {
  const { db, cleanup } = makeTempDb();
  try {
    db.resetDemoData();
    const u1 = db.saveUser({ name: 'Ania', pin: '1234', color: '#3b82f6' });
    const u2 = db.saveUser({ name: 'Kuba', pin: '5678', color: '#10b981' });
    assert.equal(db.verifyPin('1234').id, u1.id);
    assert.equal(db.verifyPin('0000'), null);

    const cat = db.getCategories().find(c => c.group_type === 'monthly');
    db.addIncome({ month: '2026-12', date: '2026-12-01', source: 'Pensja A', amount: 6000, owner_id: u1.id });
    db.addIncome({ month: '2026-12', date: '2026-12-01', source: 'Pensja B', amount: 4000, owner_id: u2.id });
    db.addExpense({ month: '2026-12', date: '2026-12-05', description: 'Zakupy', amount: 1000, category_id: cat.id, owner_id: u1.id, is_shared: 1 });
    db.addExpense({ month: '2026-12', date: '2026-12-06', description: 'Prywatne B', amount: 200, category_id: cat.id, owner_id: u2.id, is_shared: 0 });

    const cs = db.getCoupleSettlement('2026-12');
    assert.equal(cs.sharedTotal, 1000);
    assert.equal(cs.split5050.from, 'Kuba');
    assert.equal(cs.split5050.amount, 500);
    assert.equal(cs.splitProportional.from, 'Kuba');
    assert.equal(cs.splitProportional.amount, 400);
  } finally {
    cleanup();
  }
});

test('BudgetDB getDefaultMonth returns latest demo month for demo DB and current month after reset', () => {
  const { db, cleanup } = makeTempDb();
  try {
    assert.equal(db.getDefaultMonth(), '2026-06');
    db.resetDemoData();
    const now = new Date();
    const nowYm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    assert.equal(db.getDefaultMonth(), nowYm);
  } finally {
    cleanup();
  }
});
