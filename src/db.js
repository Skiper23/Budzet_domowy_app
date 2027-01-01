'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const {
  MONTH_NAMES_PL,
  formatMonthLabel,
  round2,
  normalizeDesc,
  makeImportHash,
  quarterOfMonth,
  prevMonthKey,
  computeXirr,
  computeTwr,
  computeRebalanceTrades
} = require('./finance-math');

class BudgetDB {
  constructor(dbPath) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    try {
      this.db.exec('PRAGMA journal_mode = DELETE;');
    } catch (_) {
      // If another instance holds the DB in WAL mode, the switch completes after restart
    }
    this.initSchema();
    this.ensureMigrations();
    this.seedIfEmpty();
    this.ensureBaselinePlanHistory();
    this.ensureDefaultMeta();
    this.ensureDefaultInflation();
  }

  close() {
    try { this.db.close(); } catch (_) {}
  }

  runInTransaction(fn) {
    this._txDepth = (this._txDepth || 0);
    if (this._txDepth > 0) {
      this._txDepth++;
      try {
        return fn();
      } finally {
        this._txDepth--;
      }
    }
    this.db.exec('BEGIN');
    this._txDepth = 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch (_) {}
      throw err;
    } finally {
      this._txDepth = 0;
    }
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS categories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        group_type TEXT NOT NULL CHECK(group_type IN ('monthly', 'fwn')),
        monthly_plan REAL NOT NULL DEFAULT 0,
        color TEXT NOT NULL DEFAULT '#64748b',
        sort_order INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        keyword TEXT NOT NULL UNIQUE,
        category_id INTEGER NOT NULL,
        is_fwn INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS fixed_templates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        description TEXT NOT NULL,
        amount REAL NOT NULL,
        category_id INTEGER NOT NULL,
        is_fwn INTEGER NOT NULL DEFAULT 0,
        day_of_month INTEGER NOT NULL DEFAULT 1,
        FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS month_settings (
        month TEXT PRIMARY KEY,
        start_balance REAL NOT NULL DEFAULT 0,
        prev_fwn_balance REAL NOT NULL DEFAULT 0,
        fwn_plan_monthly REAL NOT NULL DEFAULT 1150,
        surplus_fwn_pct REAL NOT NULL DEFAULT 50,
        fwn_transfer_done INTEGER NOT NULL DEFAULT 0,
        invest_transfer_done INTEGER NOT NULL DEFAULT 0,
        notes TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS expenses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        month TEXT NOT NULL,
        date TEXT NOT NULL,
        description TEXT NOT NULL,
        amount REAL NOT NULL,
        category_id INTEGER NOT NULL,
        is_fwn INTEGER NOT NULL DEFAULT 0,
        split_group_id TEXT,
        source TEXT NOT NULL DEFAULT 'manual',
        import_hash TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (category_id) REFERENCES categories(id)
      );

      CREATE INDEX IF NOT EXISTS idx_expenses_month ON expenses(month);
      CREATE INDEX IF NOT EXISTS idx_expenses_split ON expenses(split_group_id);
      CREATE INDEX IF NOT EXISTS idx_expenses_hash ON expenses(import_hash);

      CREATE TABLE IF NOT EXISTS incomes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        month TEXT NOT NULL,
        date TEXT NOT NULL,
        source TEXT NOT NULL,
        amount REAL NOT NULL,
        import_hash TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_incomes_month ON incomes(month);

      CREATE TABLE IF NOT EXISTS investment_assets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT '#3b82f6',
        contributed_total REAL NOT NULL DEFAULT 0,
        contributed_quarter REAL NOT NULL DEFAULT 0,
        current_value REAL NOT NULL DEFAULT 0,
        target_weight REAL NOT NULL DEFAULT 0,
        account_wrapper TEXT NOT NULL DEFAULT 'standard',
        sort_order INTEGER NOT NULL DEFAULT 0,
        UNIQUE(name, account_wrapper)
      );

      CREATE TABLE IF NOT EXISTS investment_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        month TEXT NOT NULL UNIQUE,
        total_value REAL NOT NULL,
        total_contributed REAL NOT NULL,
        note TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL DEFAULT 'bank',
        balance REAL NOT NULL DEFAULT 0,
        annual_rate REAL NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '#3b82f6',
        sort_order INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS csv_profiles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        separator TEXT NOT NULL DEFAULT ';',
        encoding TEXT NOT NULL DEFAULT 'auto',
        date_col INTEGER NOT NULL DEFAULT 0,
        desc_cols TEXT NOT NULL DEFAULT '1',
        amount_col INTEGER NOT NULL DEFAULT 2,
        debit_col INTEGER,
        credit_col INTEGER,
        header_row INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS budget_plan_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        effective_month TEXT NOT NULL,
        category_name TEXT NOT NULL,
        old_plan REAL NOT NULL,
        new_plan REAL NOT NULL,
        total_plan_after REAL NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        changed_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS investment_transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        asset_id INTEGER NOT NULL,
        tx_type TEXT NOT NULL CHECK(tx_type IN ('buy', 'sell', 'dividend', 'interest')),
        amount REAL NOT NULL,
        wrapper TEXT NOT NULL DEFAULT 'standard',
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (asset_id) REFERENCES investment_assets(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS inflation_monthly (
        month TEXT PRIMARY KEY,
        cpi_yoy_pct REAL NOT NULL,
        note TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        pin_hash TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '#3b82f6',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  }

  ensureMigrations() {
    const hasCol = (table, col) => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
      return cols.some(c => c.name === col);
    };
    if (!hasCol('investment_assets', 'account_wrapper')) {
      this.db.exec("ALTER TABLE investment_assets ADD COLUMN account_wrapper TEXT NOT NULL DEFAULT 'standard';");
    }
    if (!hasCol('accounts', 'is_liability')) {
      this.db.exec('ALTER TABLE accounts ADD COLUMN is_liability INTEGER NOT NULL DEFAULT 0;');
    }
    if (!hasCol('accounts', 'promo_end_date')) {
      this.db.exec("ALTER TABLE accounts ADD COLUMN promo_end_date TEXT NOT NULL DEFAULT '';");
    }
    if (!hasCol('expenses', 'owner_id')) {
      this.db.exec('ALTER TABLE expenses ADD COLUMN owner_id INTEGER DEFAULT NULL;');
    }
    if (!hasCol('expenses', 'is_shared')) {
      this.db.exec('ALTER TABLE expenses ADD COLUMN is_shared INTEGER NOT NULL DEFAULT 1;');
    }
    if (!hasCol('incomes', 'owner_id')) {
      this.db.exec('ALTER TABLE incomes ADD COLUMN owner_id INTEGER DEFAULT NULL;');
    }
    if (!hasCol('investment_assets', 'asset_kind')) {
      this.db.exec("ALTER TABLE investment_assets ADD COLUMN asset_kind TEXT NOT NULL DEFAULT 'equity_pl';");
    }
    if (!hasCol('investment_assets', 'pl_share_pct')) {
      this.db.exec('ALTER TABLE investment_assets ADD COLUMN pl_share_pct REAL NOT NULL DEFAULT 100;');
    }
    if (!hasCol('investment_assets', 'horizon')) {
      this.db.exec("ALTER TABLE investment_assets ADD COLUMN horizon TEXT NOT NULL DEFAULT 'long_retire';");
    }

    // Allow the same asset class name on different account wrappers (e.g., Zwykłe + IKE + IKZE)
    const tblDef = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='investment_assets'").get();
    if (tblDef && tblDef.sql && !tblDef.sql.includes('UNIQUE(name, account_wrapper)')) {
      this.db.exec('PRAGMA foreign_keys = OFF;');
      try {
        this.db.exec('BEGIN;');
        this.db.exec(`
          CREATE TABLE investment_assets_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            color TEXT NOT NULL DEFAULT '#3b82f6',
            contributed_total REAL NOT NULL DEFAULT 0,
            contributed_quarter REAL NOT NULL DEFAULT 0,
            current_value REAL NOT NULL DEFAULT 0,
            target_weight REAL NOT NULL DEFAULT 0,
            account_wrapper TEXT NOT NULL DEFAULT 'standard',
            sort_order INTEGER NOT NULL DEFAULT 0,
            UNIQUE(name, account_wrapper)
          );
          INSERT INTO investment_assets_new (id, name, color, contributed_total, contributed_quarter, current_value, target_weight, account_wrapper, sort_order)
          SELECT id, name, color, contributed_total, contributed_quarter, current_value, target_weight, COALESCE(account_wrapper, 'standard'), sort_order FROM investment_assets;
          DROP TABLE investment_assets;
          ALTER TABLE investment_assets_new RENAME TO investment_assets;
        `);
        this.db.exec('COMMIT;');
      } catch (err) {
        try { this.db.exec('ROLLBACK;'); } catch (_) {}
        throw err;
      } finally {
        this.db.exec('PRAGMA foreign_keys = ON;');
      }
    }
  }

  ensureDefaultMeta() {
    const defaults = {
      cpi_annual: '3.5',
      rebalance_band_pp: '5',
      ike_limit: '28260',
      ikze_limit: '11304',
      oki_limit: '100000',
      oki_savings_limit: '25000',
      oki_asset_tax_rate: '0.85',
      cushion_target_months: '6',
      strategy_manifest: 'Buduję najpierw bezpieczny bufor FWN (0–2 lata), nadwyżki lokuję w średnioterminowe cele 5–10 lat na OKI, a długoterminowo buduję kapitał emerytalny na IKE i IKZE.',
      strategy_horizon_fwn_pct: '15',
      strategy_horizon_med_pct: '35',
      strategy_horizon_long_pct: '50',
      strategy_tax_priority: 'oki_ike_ikze'
    };
    for (const [k, v] of Object.entries(defaults)) {
      if (this.getMeta(k, null) === null) this.setMeta(k, v);
    }
  }

  getInvestSettings() {
    return {
      cpi_annual: Number(this.getMeta('cpi_annual', '3.5')) || 0,
      rebalance_band_pp: Number(this.getMeta('rebalance_band_pp', '5')) || 5,
      ike_limit: Number(this.getMeta('ike_limit', '28260')) || 28260,
      ikze_limit: Number(this.getMeta('ikze_limit', '11304')) || 11304,
      oki_limit: Number(this.getMeta('oki_limit', '100000')) || 100000,
      oki_savings_limit: Number(this.getMeta('oki_savings_limit', '25000')) || 25000,
      oki_asset_tax_rate: Number(this.getMeta('oki_asset_tax_rate', '0.85')) || 0.85,
      cushion_target_months: Number(this.getMeta('cushion_target_months', '6')) || 6,
      strategy_manifest: this.getMeta('strategy_manifest', ''),
      strategy_horizon_fwn_pct: Number(this.getMeta('strategy_horizon_fwn_pct', '15')) || 0,
      strategy_horizon_med_pct: Number(this.getMeta('strategy_horizon_med_pct', '35')) || 0,
      strategy_horizon_long_pct: Number(this.getMeta('strategy_horizon_long_pct', '50')) || 0,
      strategy_tax_priority: this.getMeta('strategy_tax_priority', 'oki_ike_ikze')
    };
  }

  updateMetaSettings(payload) {
    const allowed = [
      'cpi_annual', 'rebalance_band_pp', 'ike_limit', 'ikze_limit', 'oki_limit',
      'oki_savings_limit', 'oki_asset_tax_rate', 'cushion_target_months',
      'strategy_horizon_fwn_pct', 'strategy_horizon_med_pct', 'strategy_horizon_long_pct'
    ];
    for (const k of allowed) {
      if (payload[k] !== undefined && Number.isFinite(Number(payload[k]))) {
        this.setMeta(k, String(Math.max(0, Number(payload[k]))));
      }
    }
    if (payload.strategy_manifest !== undefined) {
      this.setMeta('strategy_manifest', String(payload.strategy_manifest || '').trim());
    }
    if (payload.strategy_tax_priority !== undefined && ['ikze_ike_oki', 'ike_ikze_oki', 'oki_ike_ikze'].includes(payload.strategy_tax_priority)) {
      this.setMeta('strategy_tax_priority', payload.strategy_tax_priority);
    }
    for (const bk of ['couple_mode', 'lan_pin_required']) {
      if (payload[bk] !== undefined) {
        this.setMeta(bk, payload[bk] === '1' || payload[bk] === true || payload[bk] === 1 ? '1' : '0');
      }
    }
    return this.getInvestSettings();
  }

  ensureBaselinePlanHistory() {
    const cnt = this.db.prepare('SELECT COUNT(*) AS c FROM budget_plan_history').get().c;
    if (cnt > 0) return;
    const monthlySum = round2(
      this.db.prepare("SELECT COALESCE(SUM(monthly_plan), 0) AS s FROM categories WHERE group_type = 'monthly'").get().s
    );
    const msRow = this.db.prepare('SELECT fwn_plan_monthly, month FROM month_settings ORDER BY month ASC LIMIT 1').get();
    const fwnPlan = msRow ? round2(msRow.fwn_plan_monthly) : 1150;
    const startMonth = msRow ? msRow.month : '2026-05';
    const total = round2(monthlySum + fwnPlan);
    this.db.prepare(`
      INSERT INTO budget_plan_history (effective_month, category_name, old_plan, new_plan, total_plan_after, reason)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(startMonth, 'PLAN MIESIĘCZNY', 0, total, total, 'Plan początkowy');
  }

  getMeta(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : fallback;
  }

  setMeta(key, value) {
    this.db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run(key, String(value));
  }

  seedIfEmpty() {
    const count = this.db.prepare('SELECT COUNT(*) AS c FROM categories').get().c;
    if (count > 0) return;

    this.runInTransaction(() => {
      const insertCat = this.db.prepare(
        'INSERT INTO categories (name, group_type, monthly_plan, color, sort_order) VALUES (?, ?, ?, ?, ?)'
      );

      const monthlyCats = [
        ['DOM', 1260, '#38bdf8', 1],
        ['JEDZENIE', 300, '#facc15', 2],
        ['RESTAURACJE', 200, '#fb923c', 3],
        ['PALIWO', 300, '#64748b', 4],
        ['TRANSPORT', 130, '#a78bfa', 5],
        ['TELEKOMUNIKACJA', 120, '#94a3b8', 6],
        ['ROZRYWKA', 100, '#f87171', 7],
        ['INNE', 90, '#4ade80', 8],
        ['INWESTYCJE', 350, '#fbbf24', 9]
      ];
      monthlyCats.forEach(([name, plan, color, order]) => insertCat.run(name, 'monthly', plan, color, order));

      const fwnCats = [
        ['Ubezpieczenie', '#7c3aed', 20],
        ['Samochód + części', '#0e7490', 21],
        ['Zdrowie i higiena', '#15803d', 22],
        ['Prezenty', '#2563eb', 23],
        ['Ubrania', '#a16207', 24],
        ['Sport', '#c2410c', 25],
        ['Wakacje', '#475569', 26],
        ['Imprezy okolicznościowe', '#dc2626', 27],
        ['Elektronika', '#b45309', 28],
        ['Hobby', '#52525b', 29],
        ['Naprawy', '#6d28d9', 30],
        ['Mandaty / kary / nieplanowane', '#b91c1c', 31],
        ['Akcje charytatywne', '#059669', 32],
        ['Inne / nieplanowane', '#0f766e', 33]
      ];
      fwnCats.forEach(([name, color, order]) => insertCat.run(name, 'fwn', 0, color, order));

      const catId = (name) => this.db.prepare('SELECT id FROM categories WHERE name = ?').get(name).id;

      // Smart auto-categorization rules
      const insertRule = this.db.prepare(
        'INSERT OR IGNORE INTO rules (keyword, category_id, is_fwn) VALUES (?, ?, ?)'
      );
      const defaultRules = [
        ['biedronka', 'JEDZENIE', 0], ['lidl', 'JEDZENIE', 0], ['auchan', 'JEDZENIE', 0],
        ['dino', 'JEDZENIE', 0], ['zabka', 'JEDZENIE', 0], ['żabka', 'JEDZENIE', 0],
        ['piekarnia', 'JEDZENIE', 0], ['kaufland', 'JEDZENIE', 0], ['carrefour', 'JEDZENIE', 0],
        ['orlen', 'PALIWO', 0], ['shell', 'PALIWO', 0], ['circle', 'PALIWO', 0],
        ['moya', 'PALIWO', 0], ['paliwo', 'PALIWO', 0], ['bp ', 'PALIWO', 0],
        ['uber', 'TRANSPORT', 0], ['bolt', 'TRANSPORT', 0], ['mpk', 'TRANSPORT', 0],
        ['pkp', 'TRANSPORT', 0], ['bilet', 'TRANSPORT', 0], ['jakdojade', 'TRANSPORT', 0],
        ['orange', 'TELEKOMUNIKACJA', 0], ['play', 'TELEKOMUNIKACJA', 0], ['t-mobile', 'TELEKOMUNIKACJA', 0],
        ['internet', 'TELEKOMUNIKACJA', 0], ['swiatlowod', 'TELEKOMUNIKACJA', 0],
        ['czynsz', 'DOM', 0], ['prad', 'DOM', 0], ['gaz', 'DOM', 0],
        ['woda', 'DOM', 0], ['ikea', 'DOM', 0], ['castorama', 'DOM', 0],
        ['restauracja', 'RESTAURACJE', 0], ['pizza', 'RESTAURACJE', 0], ['sushi', 'RESTAURACJE', 0],
        ['kebab', 'RESTAURACJE', 0], ['mcdonald', 'RESTAURACJE', 0], ['kawa', 'RESTAURACJE', 0],
        ['kino', 'ROZRYWKA', 0], ['spotify', 'ROZRYWKA', 0], ['netflix', 'ROZRYWKA', 0],
        ['steam', 'ROZRYWKA', 0], ['piwo', 'ROZRYWKA', 0], ['pub', 'ROZRYWKA', 0],
        ['xtb', 'INWESTYCJE', 0], ['etf', 'INWESTYCJE', 0], ['obligacj', 'INWESTYCJE', 0],
        ['ike', 'INWESTYCJE', 0],
        ['apteka', 'Zdrowie i higiena', 1], ['lekarz', 'Zdrowie i higiena', 1],
        ['dentysta', 'Zdrowie i higiena', 1], ['rossmann', 'Zdrowie i higiena', 1],
        ['mechanik', 'Samochód + części', 1], ['opony', 'Samochód + części', 1],
        ['klocki', 'Samochód + części', 1], ['serwis', 'Samochód + części', 1],
        ['ubezpieczeni', 'Ubezpieczenie', 1], ['pzu', 'Ubezpieczenie', 1], ['warta', 'Ubezpieczenie', 1],
        ['zara', 'Ubrania', 1], ['reserved', 'Ubrania', 1], ['buty', 'Ubrania', 1], ['zalando', 'Ubrania', 1],
        ['media expert', 'Elektronika', 1], ['x-kom', 'Elektronika', 1], ['rtv euro', 'Elektronika', 1],
        ['prezent', 'Prezenty', 1], ['empik', 'Prezenty', 1]
      ];
      defaultRules.forEach(([kw, cname, fwn]) => insertRule.run(kw, catId(cname), fwn));

      // Fixed monthly templates
      const insertTpl = this.db.prepare(
        'INSERT INTO fixed_templates (description, amount, category_id, is_fwn, day_of_month) VALUES (?, ?, ?, ?, ?)'
      );
      insertTpl.run('Czynsz + opłaty administracyjne', 1150, catId('DOM'), 0, 1);
      insertTpl.run('Orange światłowód + telefon', 119, catId('TELEKOMUNIKACJA'), 0, 3);
      insertTpl.run('Stały przelew inwestycyjny', 350, catId('INWESTYCJE'), 0, 5);

      // Month settings (realistic demo for 2026-05, 2026-06)
      const insertMs = this.db.prepare(`
        INSERT INTO month_settings (month, start_balance, prev_fwn_balance, fwn_plan_monthly, surplus_fwn_pct, fwn_transfer_done, invest_transfer_done, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insertMs.run('2026-05', 1980, 4120, 1150, 50, 1, 1, 'Dane przykładowe');
      insertMs.run('2026-06', 2450, 4800, 1150, 50, 0, 0, 'Dane przykładowe — możesz wyczyścić 1 kliknięciem w Ustawieniach');

      // Sample incomes
      const insertInc = this.db.prepare(
        'INSERT INTO incomes (month, date, source, amount) VALUES (?, ?, ?, ?)'
      );
      insertInc.run('2026-05', '2026-05-01', 'Wynagrodzenie', 5400);
      insertInc.run('2026-06', '2026-06-01', 'Wynagrodzenie', 5400);
      insertInc.run('2026-06', '2026-06-10', 'Zwrot / cashback', 200);

      // Sample expenses
      const insertExp = this.db.prepare(`
        INSERT INTO expenses (month, date, description, amount, category_id, is_fwn, split_group_id, source, import_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const seedExp = (month, date, desc, amount, cname, isFwn, splitId = null) => {
        insertExp.run(month, date, desc, amount, catId(cname), isFwn ? 1 : 0, splitId, 'demo', makeImportHash(date, amount, desc));
      };

      // May 2026
      seedExp('2026-05', '2026-05-02', 'Czynsz + opłaty administracyjne', 1150.00, 'DOM', false);
      seedExp('2026-05', '2026-05-04', 'Orange światłowód + telefon', 119.00, 'TELEKOMUNIKACJA', false);
      seedExp('2026-05', '2026-05-05', 'Stały przelew inwestycyjny', 350.00, 'INWESTYCJE', false);
      seedExp('2026-05', '2026-05-08', 'Lidl zakupy spożywcze', 264.50, 'JEDZENIE', false);
      seedExp('2026-05', '2026-05-12', 'Orlen tankowanie', 245.00, 'PALIWO', false);
      seedExp('2026-05', '2026-05-18', 'Ubezpieczenie OC samochodu', 690.00, 'Ubezpieczenie', true);

      // June 2026 — non-FWN sums to 2 205,31 zł (matches user's sheet!)
      seedExp('2026-06', '2026-06-01', 'Czynsz + opłaty administracyjne', 1150.00, 'DOM', false);
      seedExp('2026-06', '2026-06-03', 'Orange światłowód + telefon', 119.00, 'TELEKOMUNIKACJA', false);
      seedExp('2026-06', '2026-06-04', 'Stały przelew inwestycyjny', 350.00, 'INWESTYCJE', false);
      seedExp('2026-06', '2026-06-04', 'Apteka + dentysta', 240.00, 'Zdrowie i higiena', true);
      // Example split receipt (100 zł total: 75 zł Jedzenie + 25 zł Rozrywka)
      seedExp('2026-06', '2026-06-05', 'Biedronka zakupy spożywcze (część)', 75.00, 'JEDZENIE', false, 'split_demo_1');
      seedExp('2026-06', '2026-06-05', 'Biedronka — piwo (wydzielone)', 25.00, 'ROZRYWKA', false, 'split_demo_1');
      seedExp('2026-06', '2026-06-06', 'Lidl zakupy', 73.50, 'JEDZENIE', false);
      seedExp('2026-06', '2026-06-06', 'Orlen tankowanie PB95', 185.40, 'PALIWO', false);
      seedExp('2026-06', '2026-06-07', 'Pizza ze znajomymi', 84.00, 'RESTAURACJE', false);
      seedExp('2026-06', '2026-06-08', 'Bilet miesięczny MPK', 110.00, 'TRANSPORT', false);
      seedExp('2026-06', '2026-06-08', 'Wymiana klocków hamulcowych', 480.00, 'Samochód + części', true);
      seedExp('2026-06', '2026-06-09', 'Kino + Spotify', 33.41, 'ROZRYWKA', false);
      seedExp('2026-06', '2026-06-10', 'Buty biegowe', 299.00, 'Ubrania', true);

      // Investment assets (sample portfolio)
      const insertAsset = this.db.prepare(`
        INSERT INTO investment_assets (name, color, contributed_total, contributed_quarter, current_value, target_weight, sort_order)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      insertAsset.run('ETF Świat (akcje globalne)', '#3b82f6', 8500, 600, 9640, 50, 1);
      insertAsset.run('Obligacje skarbowe (EDO/COI)', '#10b981', 5000, 300, 5380, 30, 2);
      insertAsset.run('Złoto (ETF / fizyczne)', '#f59e0b', 1800, 100, 2050, 10, 3);
      insertAsset.run('Gotówka / Lokata inwestycyjna', '#8b5cf6', 1500, 50, 1580, 10, 4);

      // Monthly portfolio snapshots for return calculations & chart
      const insertSnap = this.db.prepare(`
        INSERT INTO investment_snapshots (month, total_value, total_contributed, note)
        VALUES (?, ?, ?, ?)
      `);
      insertSnap.run('2026-01', 14200, 13400, 'Stan na koniec stycznia');
      insertSnap.run('2026-02', 14950, 14000, 'Wpłata lutowa + wzrost');
      insertSnap.run('2026-03', 15600, 14550, 'Koniec Q1');
      insertSnap.run('2026-04', 16320, 15150, 'Wpłata kwietniowa');
      insertSnap.run('2026-05', 17400, 15900, 'Wpłata majowa');
      insertSnap.run('2026-06', 18650, 16800, 'Stan przykładowy');

      // Accounts with interest rates
      const insertAcc = this.db.prepare(`
        INSERT INTO accounts (name, type, balance, annual_rate, note, color, sort_order)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      insertAcc.run('Konto bieżące (ROR)', 'ror', 2450, 0.0, 'Codzienne wydatki i wynagrodzenie', '#38bdf8', 1);
      insertAcc.run('Lokata / Subkonto FWN', 'fwn', 5480, 4.5, 'Osobne konto na wydatki nieregularne', '#f59e0b', 2);
      insertAcc.run('Wolne środki pod inwestycje', 'free_invest', 2300, 4.0, 'Czeka na wpłatę na portfel', '#a78bfa', 3);
      insertAcc.run('Poduszka finansowa', 'savings', 10000, 5.2, 'Lokata / konto oszczędnościowe', '#10b981', 4);

      this.setMeta('demo_data', '1');
      this.setMeta('created_at', new Date().toISOString());
    });
  }

  resetDemoData() {
    this.runInTransaction(() => {
      this.db.exec('DELETE FROM expenses;');
      this.db.exec('DELETE FROM incomes;');
      this.db.exec('DELETE FROM month_settings;');
      this.db.exec('DELETE FROM investment_snapshots;');
      this.db.exec('UPDATE investment_assets SET contributed_total = 0, contributed_quarter = 0, current_value = 0;');
      this.db.exec('UPDATE accounts SET balance = 0;');
      this.setMeta('demo_data', '0');
    });
  }

  // --- READ HELPERS ---
  getCategories() {
    return this.db.prepare('SELECT * FROM categories ORDER BY sort_order ASC, id ASC').all();
  }

  getRules() {
    return this.db.prepare(`
      SELECT r.id, r.keyword, r.category_id, r.is_fwn, c.name AS category_name, c.color AS category_color
      FROM rules r
      JOIN categories c ON c.id = r.category_id
      ORDER BY length(r.keyword) DESC, r.keyword ASC
    `).all();
  }

  getFixedTemplates() {
    return this.db.prepare(`
      SELECT t.id, t.description, t.amount, t.category_id, t.is_fwn, t.day_of_month,
             c.name AS category_name, c.color AS category_color
      FROM fixed_templates t
      JOIN categories c ON c.id = t.category_id
      ORDER BY t.day_of_month ASC, t.id ASC
    `).all();
  }

  getCsvProfiles() {
    return this.db.prepare('SELECT * FROM csv_profiles ORDER BY id ASC').all();
  }

  getAvailableMonths(currentMonth) {
    const set = new Set();
    if (currentMonth) set.add(currentMonth);
    this.db.prepare('SELECT DISTINCT month FROM month_settings').all().forEach(r => set.add(r.month));
    this.db.prepare('SELECT DISTINCT month FROM expenses').all().forEach(r => set.add(r.month));
    this.db.prepare('SELECT DISTINCT month FROM incomes').all().forEach(r => set.add(r.month));
    // Always offer previous/next month around current
    const now = new Date();
    const thisYm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    set.add(thisYm);
    return Array.from(set).sort().reverse().map(m => ({ value: m, label: formatMonthLabel(m) }));
  }

  ensureMonthSettings(month) {
    let row = this.db.prepare('SELECT * FROM month_settings WHERE month = ?').get(month);
    if (!row) {
      // Carry forward FWN balance from previous month if it exists
      const prev = prevMonthKey(month);
      let carryFwn = 0;
      let carryPlan = 1150;
      let carrySplit = 50;
      const prevRow = this.db.prepare('SELECT * FROM month_settings WHERE month = ?').get(prev);
      if (prevRow) {
        const prevCalc = this.computeMonthSummary(prev);
        carryFwn = prevCalc.fwnNextMonth;
        carryPlan = prevRow.fwn_plan_monthly;
        carrySplit = prevRow.surplus_fwn_pct;
      }
      this.db.prepare(`
        INSERT INTO month_settings (month, start_balance, prev_fwn_balance, fwn_plan_monthly, surplus_fwn_pct)
        VALUES (?, ?, ?, ?, ?)
      `).run(month, 0, round2(carryFwn), carryPlan, carrySplit);
      row = this.db.prepare('SELECT * FROM month_settings WHERE month = ?').get(month);
    }
    return row;
  }

  getExpenses(month) {
    return this.db.prepare(`
      SELECT e.*, c.name AS category_name, c.color AS category_color, c.group_type AS category_group
      FROM expenses e
      JOIN categories c ON c.id = e.category_id
      WHERE e.month = ?
      ORDER BY e.date DESC, e.id DESC
    `).all(month);
  }

  getExpensesByRange(fromDate, toDate) {
    const f = /^\d{4}-\d{2}-\d{2}$/.test(fromDate || '') ? fromDate : '1900-01-01';
    const t = /^\d{4}-\d{2}-\d{2}$/.test(toDate || '') ? toDate : '2999-12-31';
    return this.db.prepare(`
      SELECT e.*, c.name AS category_name, c.color AS category_color, c.group_type AS category_group
      FROM expenses e
      JOIN categories c ON c.id = e.category_id
      WHERE e.date >= ? AND e.date <= ?
      ORDER BY e.date DESC, e.id DESC
    `).all(f, t);
  }

  ensureHistoricalRules() {
    const cats = this.getCategories();
    const cid = (name) => {
      const found = cats.find(c => c.name.toLowerCase() === name.toLowerCase());
      return found ? found.id : null;
    };
    const ins = this.db.prepare('INSERT OR IGNORE INTO rules (keyword, category_id, is_fwn) VALUES (?, ?, ?)');
    const extra = [
      ['zakupy', 'JEDZENIE', 0], ['obiad', 'RESTAURACJE', 0], ['burger', 'RESTAURACJE', 0],
      ['lody', 'RESTAURACJE', 0], ['hotdog', 'RESTAURACJE', 0], ['kfc', 'RESTAURACJE', 0],
      ['mc', 'RESTAURACJE', 0], ['akademik', 'DOM', 0], ['wynajem', 'DOM', 0],
      ['prąd', 'DOM', 0], ['skm', 'TRANSPORT', 0], ['tramwaj', 'TRANSPORT', 0],
      ['autobus', 'TRANSPORT', 0], ['metro', 'TRANSPORT', 0], ['parking', 'INNE', 0],
      ['kluby', 'ROZRYWKA', 0], ['bar', 'ROZRYWKA', 0], ['bilard', 'ROZRYWKA', 0],
      ['sylwester', 'ROZRYWKA', 0], ['mecz', 'ROZRYWKA', 0], ['kwadratowa', 'ROZRYWKA', 0],
      ['domówki', 'ROZRYWKA', 0], ['canal+', 'TELEKOMUNIKACJA', 0], ['doładowanie', 'TELEKOMUNIKACJA', 0],
      ['fryzjer', 'Zdrowie i higiena', 1], ['pranie', 'Zdrowie i higiena', 1],
      ['leki', 'Zdrowie i higiena', 1], ['krople', 'Zdrowie i higiena', 1],
      ['kurtka', 'Ubrania', 1], ['torebka', 'Ubrania', 1],
      ['okulary', 'Sport', 1], ['siłownia', 'Sport', 1], ['łyżwy', 'Sport', 1],
      ['laptop', 'Elektronika', 1], ['pendrive', 'Elektronika', 1],
      ['ładowarka', 'Elektronika', 1], ['drukarka', 'Elektronika', 1],
      ['narzędzi', 'Naprawy', 1], ['muzeum', 'Wakacje', 1],
      ['katedra', 'Wakacje', 1], ['wypad', 'Wakacje', 1],
      ['ukraina', 'Akcje charytatywne', 1], ['pomoc', 'Akcje charytatywne', 1],
      ['kwiaty', 'Prezenty', 1]
    ];
    for (const [kw, cname, fwn] of extra) {
      const id = cid(cname);
      if (id) ins.run(kw, id, fwn);
    }
  }

  getAllExpenses() {
    return this.db.prepare(`
      SELECT e.*, c.name AS category_name, c.color AS category_color, c.group_type AS category_group
      FROM expenses e
      JOIN categories c ON c.id = e.category_id
      ORDER BY e.date DESC, e.id DESC
    `).all();
  }

  getIncomes(month) {
    return this.db.prepare('SELECT * FROM incomes WHERE month = ? ORDER BY date DESC, id DESC').all(month);
  }

  getAllIncomes() {
    return this.db.prepare('SELECT * FROM incomes ORDER BY date DESC, id DESC').all();
  }

  getExistingImportHashes() {
    const hashes = new Set();
    this.db.prepare('SELECT import_hash FROM expenses WHERE import_hash IS NOT NULL').all().forEach(r => hashes.add(r.import_hash));
    this.db.prepare('SELECT import_hash FROM incomes WHERE import_hash IS NOT NULL').all().forEach(r => hashes.add(r.import_hash));
    return hashes;
  }

  matchRule(text) {
    const norm = normalizeDesc(text);
    const lower = String(text || '').toLowerCase();
    const rules = this.getRules();
    for (const r of rules) {
      const kwNorm = normalizeDesc(r.keyword);
      const kwLower = r.keyword.toLowerCase();
      if ((kwLower && lower.includes(kwLower)) || (kwNorm && norm.includes(kwNorm))) {
        return r;
      }
    }
    return null;
  }

  computeMonthSummary(month) {
    const categories = this.getCategories();
    const ms = this.db.prepare('SELECT * FROM month_settings WHERE month = ?').get(month) || {
      month,
      start_balance: 0,
      prev_fwn_balance: 0,
      fwn_plan_monthly: 1150,
      surplus_fwn_pct: 50,
      fwn_transfer_done: 0,
      invest_transfer_done: 0,
      notes: ''
    };
    const expenses = this.getExpenses(month);
    const incomes = this.getIncomes(month);

    const monthlyCats = categories.filter(c => c.group_type === 'monthly');
    const spentByCat = {};
    monthlyCats.forEach(c => { spentByCat[c.id] = 0; });

    let regularNoInv = 0;
    let plannedInvSpent = 0;
    let fwnActualSpent = 0;
    const fwnBySub = {};

    expenses.forEach(e => {
      if (e.is_fwn) {
        fwnActualSpent += e.amount;
        if (!fwnBySub[e.category_name]) {
          fwnBySub[e.category_name] = { name: e.category_name, color: e.category_color, total: 0, count: 0 };
        }
        fwnBySub[e.category_name].total += e.amount;
        fwnBySub[e.category_name].count += 1;
      } else {
        spentByCat[e.category_id] = (spentByCat[e.category_id] || 0) + e.amount;
        if (e.category_name === 'INWESTYCJE') {
          plannedInvSpent += e.amount;
        } else {
          regularNoInv += e.amount;
        }
      }
    });

    const planRows = monthlyCats
      .filter(c => c.name !== 'INWESTYCJE')
      .map(c => {
        const spent = round2(spentByCat[c.id] || 0);
        const plan = round2(c.monthly_plan);
        return {
          category_id: c.id,
          name: c.name,
          color: c.color,
          plan,
          spent,
          remaining: round2(plan - spent),
          pct: plan > 0 ? Math.round((spent / plan) * 100) : 0
        };
      });

    const invPlanCat = monthlyCats.find(c => c.name === 'INWESTYCJE');
    const invPlanMonthly = invPlanCat ? round2(invPlanCat.monthly_plan) : 350;
    const fwnPlanMonthly = round2(ms.fwn_plan_monthly);
    const livingCats = monthlyCats.filter(c => c.name !== 'INWESTYCJE');
    const planWithoutFwn = round2(livingCats.reduce((s, c) => s + Number(c.monthly_plan || 0), 0));
    const totalMonthlyPlan = round2(planWithoutFwn + fwnPlanMonthly);

    const invTxMonth = round2(
      this.db.prepare("SELECT COALESCE(SUM(amount), 0) AS s FROM investment_transactions WHERE tx_type = 'buy' AND date LIKE ?").get(`${month}-%`).s
    );
    const investedThisMonth = round2(plannedInvSpent + invTxMonth);

    const regularWithInv = round2(regularNoInv);
    const incomeTotal = round2(incomes.reduce((s, i) => s + Number(i.amount || 0), 0));
    const totalExpensesWithFwnReserve = round2(regularNoInv + fwnPlanMonthly);
    const diff = round2(incomeTotal - totalExpensesWithFwnReserve);

    const splitPct = Math.max(0, Math.min(100, Number(ms.surplus_fwn_pct ?? 50)));
    const surplusFwn = diff > 0 ? round2(diff * (splitPct / 100)) : 0;
    const surplusInv = diff > 0 ? round2(diff - surplusFwn) : 0;

    const fwnDepositTotal = round2(fwnPlanMonthly + surplusFwn);
    const fwnSaldoAfterSpend = round2(Number(ms.prev_fwn_balance || 0) - fwnActualSpent);
    const fwnNextMonthProjected = round2(fwnSaldoAfterSpend + fwnDepositTotal);
    const fwnNextMonthActual = ms.fwn_transfer_done ? fwnNextMonthProjected : fwnSaldoAfterSpend;
    const fwnNextMonth = fwnNextMonthActual;
    const annualFwnPlan = round2(fwnPlanMonthly * 12);
    const fwnCeiling = round2(annualFwnPlan * 1.5);
    const fwnAnnualRatioPct = annualFwnPlan > 0 ? Math.round((fwnNextMonth / annualFwnPlan) * 100) : 0;
    const fwnExcessToCushion = (annualFwnPlan > 0 && fwnNextMonth >= fwnCeiling)
      ? round2(fwnNextMonth - annualFwnPlan)
      : 0;

    // Total investment contribution recommended for the month (planned fixed + half surplus)
    const totalInvestRecommended = round2(invPlanMonthly + surplusInv);
    const totalInvestWithActualPlanned = round2(plannedInvSpent + surplusInv);
    // Net transfer to FWN account if FWN expenses were paid out of ROR
    const fwnTransferNetIfPaidFromRor = round2(fwnDepositTotal - fwnActualSpent);

    const expectedRorBalance = round2(
      Number(ms.start_balance || 0) + incomeTotal - regularWithInv - fwnPlanMonthly - surplusFwn - surplusInv
    );
    const savingsTotal = round2(fwnDepositTotal + totalInvestRecommended);
    const savingsRatePct = incomeTotal > 0 ? round2((savingsTotal / incomeTotal) * 100) : 0;
    const investRatePct = incomeTotal > 0 ? round2((totalInvestRecommended / incomeTotal) * 100) : 0;

    return {
      month,
      label: formatMonthLabel(month),
      settings: ms,
      planRows,
      fwnBreakdown: Object.values(fwnBySub).map(x => ({ ...x, total: round2(x.total) })).sort((a, b) => b.total - a.total),
      regularNoInv: round2(regularNoInv),
      plannedInvSpent: round2(plannedInvSpent),
      investedThisMonth,
      invTxMonth,
      regularWithInv,
      fwnActualSpent: round2(fwnActualSpent),
      planWithoutFwn,
      fwnPlanMonthly,
      invPlanMonthly,
      totalMonthlyPlan,
      incomeTotal,
      totalExpensesWithFwnReserve,
      diff,
      surplusFwnPct: splitPct,
      surplusFwn,
      surplusInv,
      fwnDepositTotal,
      fwnTransferNetIfPaidFromRor,
      fwnSaldoAfterSpend,
      fwnNextMonth,
      fwnNextMonthActual,
      fwnNextMonthProjected,
      annualFwnPlan,
      fwnCeiling,
      fwnAnnualRatioPct,
      fwnExcessToCushion,
      totalInvestRecommended,
      totalInvestWithActualPlanned,
      expectedRorBalance,
      savingsTotal,
      savingsRatePct,
      investRatePct
    };
  }

  _computeXirr(cashflows) {
    return computeXirr(cashflows);
  }

  getInvestmentsData(deposit = 0, mode = 'buy_only', wrapperFilter = 'all', depositTarget = 'all', horizonFilter = 'all') {
    const settings = this.getInvestSettings();
    const allAssets = this.db.prepare('SELECT * FROM investment_assets ORDER BY sort_order ASC, id ASC').all();
    const defaultHorizonFor = (a) => {
      if (a.horizon && ['fwn_short', 'medium_5_10', 'long_retire'].includes(a.horizon)) return a.horizon;
      const w = a.account_wrapper || 'standard';
      if (w === 'ike' || w === 'ikze') return 'long_retire';
      if (a.asset_kind === 'savings' || a.asset_kind === 'bonds_treasury') return 'fwn_short';
      return 'medium_5_10';
    };
    const assets = allAssets.filter(a => {
      if (wrapperFilter && wrapperFilter !== 'all' && (a.account_wrapper || 'standard') !== wrapperFilter) return false;
      if (horizonFilter && horizonFilter !== 'all' && defaultHorizonFor(a) !== horizonFilter) return false;
      return true;
    });
    const snapshots = this.db.prepare('SELECT * FROM investment_snapshots ORDER BY month ASC').all();
    const transactions = this.db.prepare(`
      SELECT t.*, a.name AS asset_name, a.color AS asset_color
      FROM investment_transactions t
      JOIN investment_assets a ON a.id = t.asset_id
      ORDER BY t.date DESC, t.id DESC
      LIMIT 50
    `).all();

    const safeDeposit = round2(Math.max(0, Number(deposit) || 0));
    const totalCurrentValue = round2(assets.reduce((s, a) => s + Number(a.current_value || 0), 0));
    const totalContributed = round2(assets.reduce((s, a) => s + Number(a.contributed_total || 0), 0));
    const totalQuarterContrib = round2(assets.reduce((s, a) => s + Number(a.contributed_quarter || 0), 0));
    const totalTargetWeight = round2(assets.reduce((s, a) => s + Number(a.target_weight || 0), 0));
    const totalAfterDeposit = round2(totalCurrentValue + safeDeposit);

    const targetList = (depositTarget && depositTarget !== 'all')
      ? String(depositTarget).split(',').map(s => s.trim()).filter(Boolean)
      : [];
    const targetSet = targetList.length ? new Set(targetList) : null;
    const isEligible = (a) => !targetSet || targetSet.has(a.account_wrapper || 'standard');
    const trades = computeRebalanceTrades(assets, safeDeposit, mode, isEligible);

    // Statutory OKI (Ustawa z 3.07.2026, weszła w życie 1.01.2027):
    // 100 000 zł łączny limit (w tym maks. 25 000 zł na część oszczędnościową: obligacje skarbowe / lokaty / gotówka)
    // Nadwyżka ponad limit podlega rocznemu podatkowi od aktywów 0,85% (niezależnie od wyniku)
    const okiAssets = allAssets.filter(a => (a.account_wrapper || 'standard') === 'oki');
    const isOkiSavingsKind = (a) => a.asset_kind === 'bonds_treasury' || a.asset_kind === 'savings';
    const isOkiQualifying = (a) => {
      const kind = a.asset_kind || 'equity_pl';
      if (kind === 'equity_foreign') return false;
      if (kind === 'etf_pl') return Number(a.pl_share_pct ?? 100) >= 50;
      return true;
    };
    const okiSavingsValue = round2(okiAssets.filter(isOkiSavingsKind).reduce((s, a) => s + Number(a.current_value || 0), 0));
    const okiInvestValue = round2(okiAssets.filter(a => !isOkiSavingsKind(a) && isOkiQualifying(a)).reduce((s, a) => s + Number(a.current_value || 0), 0));
    const okiNonQualifyingValue = round2(okiAssets.filter(a => !isOkiQualifying(a)).reduce((s, a) => s + Number(a.current_value || 0), 0));
    const okiValue = round2(okiSavingsValue + okiInvestValue);
    const okiSavingsLimit = settings.oki_savings_limit || 25000;
    const okiTotalLimit = settings.oki_limit || 100000;
    const okiSavingsExcess = round2(Math.max(0, okiSavingsValue - okiSavingsLimit));
    const okiRemainingForInvest = round2(Math.max(0, okiTotalLimit - Math.min(okiSavingsValue, okiSavingsLimit)));
    const okiInvestExcess = round2(Math.max(0, okiInvestValue - okiRemainingForInvest));
    const okiExcessValue = round2(okiSavingsExcess + okiInvestExcess);
    const okiEstimatedAnnualAssetTax = round2(okiExcessValue * ((settings.oki_asset_tax_rate || 0.85) / 100));
    const okiWithinLimit = okiExcessValue <= 0;
    const okiTotalRemaining = round2(Math.max(0, okiTotalLimit - okiValue));
    const okiSavingsRemaining = round2(Math.max(0, okiSavingsLimit - okiSavingsValue));

    const allPortfolioValue = round2(allAssets.reduce((s, a) => s + Number(a.current_value || 0), 0));
    const horizonBuckets = {
      fwn_short: { key: 'fwn_short', label: 'FWN / Krótki termin (0–2 lata)', value: 0, count: 0, hint: 'Konto oszczędnościowe lub obligacje skarbowe (sub-pula OKI do 25 tys. zł)' },
      medium_5_10: { key: 'medium_5_10', label: 'Średni termin (5–10 lat)', value: 0, count: 0, hint: 'OKI (pula 100 tys. zł bez blokady wieku) lub obligacje EDO/TOS i ETF' },
      long_retire: { key: 'long_retire', label: 'Długi termin / Emerytura (10+ lat)', value: 0, count: 0, hint: 'IKZE (ulga PIT) i IKE (0% Belki do 60/65 r.ż.)' }
    };
    for (const a of allAssets) {
      const h = defaultHorizonFor(a);
      horizonBuckets[h].value = round2(horizonBuckets[h].value + Number(a.current_value || 0));
      horizonBuckets[h].count += 1;
    }
    const horizonSummary = Object.values(horizonBuckets).map(b => ({
      ...b,
      pct: allPortfolioValue > 0 ? round2((b.value / allPortfolioValue) * 100) : 0
    }));
    const classMap = new Map();
    for (const a of allAssets) {
      const key = String(a.name || '').trim().toLowerCase();
      if (!key) continue;
      if (!classMap.has(key)) {
        classMap.set(key, {
          name: String(a.name || '').trim(),
          color: a.color || '#3b82f6',
          accounts: [],
          count: 0,
          contributed_total: 0,
          current_value: 0,
          target_weight: 0
        });
      }
      const g = classMap.get(key);
      const w = a.account_wrapper || 'standard';
      if (!g.accounts.includes(w)) g.accounts.push(w);
      g.count += 1;
      g.contributed_total = round2(g.contributed_total + Number(a.contributed_total || 0));
      g.current_value = round2(g.current_value + Number(a.current_value || 0));
      g.target_weight = round2(g.target_weight + Number(a.target_weight || 0));
    }
    const assetClassSummary = Array.from(classMap.values()).map(g => ({
      ...g,
      current_weight_pct: allPortfolioValue > 0 ? round2((g.current_value / allPortfolioValue) * 100) : 0
    })).sort((a, b) => b.current_value - a.current_value);
    const hasMultiAccountClasses = assetClassSummary.some(g => g.count > 1);

    const bandPp = settings.rebalance_band_pp;
    const computedAssets = assets.map((a, idx) => {
      const trade = trades[idx];
      const currentVal = round2(a.current_value);
      const contribTotal = round2(a.contributed_total);
      const contribQuarter = round2(a.contributed_quarter);
      const valueAfter = round2(currentVal + trade);
      const returnPln = round2(currentVal - contribTotal);
      const wrapper = a.account_wrapper || 'standard';
      const okiQualifies = wrapper !== 'oki' || isOkiQualifying(a);
      const belkaExempt = wrapper === 'ike' || wrapper === 'ikze' || (wrapper === 'oki' && okiQualifies && okiWithinLimit);
      const returnNetPln = (returnPln > 0 && !belkaExempt) ? round2(returnPln * 0.81) : returnPln;
      const returnPct = contribTotal > 0 ? round2((returnPln / contribTotal) * 100) : 0;
      const weightBefore = totalCurrentValue > 0 ? round2((currentVal / totalCurrentValue) * 100) : 0;
      const weightAfter = totalAfterDeposit > 0 ? round2((valueAfter / totalAfterDeposit) * 100) : 0;
      const weightDeviation = round2(weightAfter - Number(a.target_weight || 0));
      let action = 'TRZYMAJ';
      if (trade > 0.5) action = 'KUP';
      else if (trade < -0.5) action = 'SPRZEDAJ';

      return {
        ...a,
        account_wrapper: wrapper,
        horizon: defaultHorizonFor(a),
        belka_exempt: belkaExempt,
        contributed_total: contribTotal,
        contributed_quarter: contribQuarter,
        current_value: currentVal,
        target_weight: round2(a.target_weight),
        value_after: valueAfter,
        return_pln: returnPln,
        return_net_pln: returnNetPln,
        return_pct: returnPct,
        weight_before: weightBefore,
        weight_after: weightAfter,
        weight_deviation: weightDeviation,
        outside_band: Math.abs(weightDeviation) >= bandPp,
        trade_amount: trade,
        action
      };
    });

    const calcPeriod = (startSnap, endVal, endContrib, label) => {
      if (!startSnap) return { label, profit_pln: 0, profit_pct: 0, hasData: false };
      const netFlow = Number(endContrib) - Number(startSnap.total_contributed);
      const profitPln = round2((Number(endVal) - Number(startSnap.total_value)) - netFlow);
      const base = Number(startSnap.total_value) + 0.5 * Math.max(0, netFlow);
      const profitPct = base > 0 ? round2((profitPln / base) * 100) : 0;
      return { label, profit_pln: profitPln, profit_pct: profitPct, from: startSnap.month, hasData: true };
    };

    const allTimeProfit = round2(totalCurrentValue - totalContributed);
    const allTimeNetProfit = round2(computedAssets.reduce((s, a) => s + a.return_net_pln, 0));
    const allTimePct = totalContributed > 0 ? round2((allTimeProfit / totalContributed) * 100) : 0;

    let monthlyGain = { label: 'Zysk miesięczny', profit_pln: 0, profit_pct: 0, hasData: false };
    let quarterlyGain = { label: 'Zysk kwartalny', profit_pln: 0, profit_pct: 0, hasData: false };
    let yearlyGain = { label: 'Zysk roczny (YTD)', profit_pln: 0, profit_pct: 0, hasData: false };
    let twrPct = null;
    let xirrPct = null;

    if (snapshots.length >= 2) {
      const latest = snapshots[snapshots.length - 1];
      const prev = snapshots[snapshots.length - 2];
      monthlyGain = calcPeriod(prev, latest.total_value, latest.total_contributed, `${prev.month} → ${latest.month}`);
      const qStartIdx = Math.max(0, snapshots.length - 4);
      quarterlyGain = calcPeriod(snapshots[qStartIdx], latest.total_value, latest.total_contributed, `${snapshots[qStartIdx].month} → ${latest.month}`);
      const latestYear = latest.month.slice(0, 4);
      const firstOfYear = snapshots.find(s => s.month.startsWith(latestYear)) || snapshots[0];
      yearlyGain = calcPeriod(firstOfYear, latest.total_value, latest.total_contributed, `YTD ${latestYear}`);

      // Chain-linked TWR (Time-Weighted Return)
      const twrRes = computeTwr(snapshots);
      twrPct = twrRes.twrPct;

      // XIRR (Money-Weighted annualized return)
      const snapDate = (ym) => {
        const [y, m] = ym.split('-').map(Number);
        return new Date(Date.UTC(y, m - 1, 28));
      };
      const cfs = [{ date: snapDate(snapshots[0].month), amount: -Number(snapshots[0].total_value) }];
      for (let i = 1; i < snapshots.length; i++) {
        const nf = Number(snapshots[i].total_contributed) - Number(snapshots[i - 1].total_contributed);
        if (Math.abs(nf) > 0.01) cfs.push({ date: snapDate(snapshots[i].month), amount: -nf });
      }
      cfs.push({ date: snapDate(latest.month), amount: Number(latest.total_value) });
      xirrPct = this._computeXirr(cfs);
    }

    const baseNominal = xirrPct !== null ? xirrPct : (twrPct !== null ? twrPct : allTimePct);
    const cpi = settings.cpi_annual;
    const realReturnPct = round2((((1 + baseNominal / 100) / (1 + cpi / 100)) - 1) * 100);

    // Annual IKE / IKZE contribution limits (from investment_transactions for current year)
    const curYear = String(new Date().getFullYear());
    const ikeUsed = round2(
      this.db.prepare("SELECT COALESCE(SUM(amount), 0) AS s FROM investment_transactions WHERE tx_type = 'buy' AND wrapper = 'ike' AND date LIKE ?").get(`${curYear}-%`).s
    );
    const ikzeUsed = round2(
      this.db.prepare("SELECT COALESCE(SUM(amount), 0) AS s FROM investment_transactions WHERE tx_type = 'buy' AND wrapper = 'ikze' AND date LIKE ?").get(`${curYear}-%`).s
    );
    const limitHistRows = this.db.prepare(`
      SELECT substr(date, 1, 4) AS yr, wrapper, COALESCE(SUM(amount), 0) AS total
      FROM investment_transactions
      WHERE tx_type = 'buy' AND wrapper IN ('ike', 'ikze')
      GROUP BY yr, wrapper
      ORDER BY yr DESC
    `).all();
    const limitHistMap = new Map();
    for (const r of limitHistRows) {
      if (!r.yr) continue;
      if (!limitHistMap.has(r.yr)) limitHistMap.set(r.yr, { year: r.yr, ike: 0, ikze: 0 });
      const entry = limitHistMap.get(r.yr);
      if (r.wrapper === 'ike') entry.ike = round2(r.total);
      if (r.wrapper === 'ikze') entry.ikze = round2(r.total);
    }
    const limitsHistory = Array.from(limitHistMap.values());

    const ikeRemaining = round2(Math.max(0, settings.ike_limit - ikeUsed));
    const ikzeRemaining = round2(Math.max(0, settings.ikze_limit - ikzeUsed));
    const exemptGainPln = round2(allAssets.reduce((s, a) => {
      const w = a.account_wrapper || 'standard';
      const isEx = w === 'ike' || w === 'ikze' || (w === 'oki' && isOkiQualifying(a) && okiWithinLimit);
      if (!isEx) return s;
      return s + Math.max(0, Number(a.current_value || 0) - Number(a.contributed_total || 0));
    }, 0));
    const standardGainPln = round2(allAssets.reduce((s, a) => {
      const w = a.account_wrapper || 'standard';
      if (w !== 'standard' && !(w === 'oki' && !isOkiQualifying(a))) return s;
      return s + Math.max(0, Number(a.current_value || 0) - Number(a.contributed_total || 0));
    }, 0));
    const belkaSavedPln = round2(exemptGainPln * 0.19);
    const potentialBelkaPln = round2(standardGainPln * 0.19);

    const okiNotes = [];
    if (okiNonQualifyingValue > 0) {
      okiNotes.push(`Uwaga OKI: ${okiNonQualifyingValue.toFixed(0)} zł w aktywach zagranicznych / <50% PL nie korzysta ze zwolnienia OKI (podatek Belki 19%).`);
    }
    if (okiSavingsExcess > 0) {
      okiNotes.push(`Przekroczono sub-limit oszczędnościowy OKI 25 000 zł o ${okiSavingsExcess.toFixed(0)} zł (szac. podatek 0,85%: ${round2(okiSavingsExcess * 0.0085).toFixed(2)} zł/rok). Nowe obligacje skarbowe/gotówkę kieruj na IKE lub poza OKI.`);
    }
    if (okiInvestExcess > 0) {
      okiNotes.push(`Przekroczono łączny limit OKI 100 000 zł o ${okiInvestExcess.toFixed(0)} zł — szac. podatek od aktywów: ${okiEstimatedAnnualAssetTax.toFixed(2)} zł/rok.`);
    }

    let taxAdvice = 'Limity IKE/IKZE oraz limity OKI są w pełni wykorzystane — kolejne wpłaty kieruj na konto zwykłe.';
    if (ikzeRemaining > 0 && ikeRemaining > 0) {
      taxAdvice = `Masz wolne limity: IKZE (${ikzeRemaining.toFixed(0)} zł — ulga PIT + 0% Belki) oraz IKE (${ikeRemaining.toFixed(0)} zł — 0% Belki).` +
        (okiTotalRemaining > 0 ? ` Na OKI zostało ${okiTotalRemaining.toFixed(0)} zł limitu (w tym ${okiSavingsRemaining.toFixed(0)} zł na obligacje/gotówkę).` : '');
    } else if (ikzeRemaining > 0) {
      taxAdvice = `Pozostało ${ikzeRemaining.toFixed(0)} zł limitu IKZE (odliczenie PIT + 0% Belki).` +
        (okiTotalRemaining > 0 ? ` Alternatywnie na OKI zostało ${okiTotalRemaining.toFixed(0)} zł limitu.` : '');
    } else if (ikeRemaining > 0) {
      taxAdvice = `Pozostało ${ikeRemaining.toFixed(0)} zł limitu IKE (0% Belki).` +
        (okiTotalRemaining > 0 ? ` Na OKI masz też ${okiTotalRemaining.toFixed(0)} zł wolnego limitu (w tym ${okiSavingsRemaining.toFixed(0)} zł na obligacje/gotówkę).` : '');
    } else if (okiTotalRemaining > 0) {
      taxAdvice = `Limity IKE/IKZE wykorzystane — na OKI zostało ${okiTotalRemaining.toFixed(0)} zł limitu zwolnionego z Belki (w tym ${okiSavingsRemaining.toFixed(0)} zł na obligacje skarbowe/lokaty).`;
    }
    if (okiNotes.length) taxAdvice = okiNotes.join(' ') + ' ' + taxAdvice;

    const inflationMonthly = this.getMonthlyInflation();
    const inflationMap = new Map(inflationMonthly.map(r => [r.month, Number(r.cpi_yoy_pct)]));

    let cumCpiFactor = 1;
    let cpiSpanSum = 0;
    let cpiSpanCount = 0;
    const enrichedSnapshots = snapshots.map((s, idx) => {
      const profitTotal = round2(s.total_value - s.total_contributed);
      let monthProfit = 0;
      let monthProfitPct = 0;
      const monthCpi = inflationMap.has(s.month) ? inflationMap.get(s.month) : settings.cpi_annual;
      if (idx > 0) {
        const p = snapshots[idx - 1];
        const nf = s.total_contributed - p.total_contributed;
        monthProfit = round2((s.total_value - p.total_value) - nf);
        const base = p.total_value + 0.5 * Math.max(0, nf);
        monthProfitPct = base > 0 ? round2((monthProfit / base) * 100) : 0;
        const mRate = Math.pow(Math.max(0.01, 1 + monthCpi / 100), 1 / 12) - 1;
        cumCpiFactor *= (1 + mRate);
        cpiSpanSum += monthCpi;
        cpiSpanCount++;
      }
      const realValue = round2(s.total_value / cumCpiFactor);
      return {
        ...s,
        label: formatMonthLabel(s.month),
        profit_total: profitTotal,
        month_profit: monthProfit,
        month_profit_pct: monthProfitPct,
        cpi_yoy_pct: monthCpi,
        real_value: realValue
      };
    });

    const effectiveCpi = cpiSpanCount > 0 ? round2(cpiSpanSum / cpiSpanCount) : settings.cpi_annual;
    const realReturnEffectivePct = round2((((1 + baseNominal / 100) / (1 + effectiveCpi / 100)) - 1) * 100);

    return {
      deposit: safeDeposit,
      mode,
      wrapperFilter,
      settings,
      allAssets: allAssets.map(a => ({
        id: a.id,
        name: a.name,
        color: a.color,
        account_wrapper: a.account_wrapper || 'standard',
        target_weight: round2(a.target_weight),
        current_value: round2(a.current_value)
      })),
      assets: computedAssets,
      assetClassSummary,
      horizonSummary,
      hasMultiAccountClasses,
      transactions,
      limits: {
        year: curYear,
        ike: { used: ikeUsed, limit: settings.ike_limit, remaining: ikeRemaining, pct: settings.ike_limit > 0 ? Math.min(100, round2((ikeUsed / settings.ike_limit) * 100)) : 0 },
        ikze: { used: ikzeUsed, limit: settings.ikze_limit, remaining: ikzeRemaining, pct: settings.ikze_limit > 0 ? Math.min(100, round2((ikzeUsed / settings.ikze_limit) * 100)) : 0 },
        oki: {
          used: okiValue,
          limit: okiTotalLimit,
          remaining: okiTotalRemaining,
          pct: okiTotalLimit > 0 ? Math.min(100, round2((okiValue / okiTotalLimit) * 100)) : 0,
          savingsUsed: okiSavingsValue,
          savingsLimit: okiSavingsLimit,
          savingsRemaining: okiSavingsRemaining,
          savingsPct: okiSavingsLimit > 0 ? Math.min(100, round2((okiSavingsValue / okiSavingsLimit) * 100)) : 0,
          investUsed: okiInvestValue,
          nonQualifyingValue: okiNonQualifyingValue,
          excessValue: okiExcessValue,
          assetTaxRate: settings.oki_asset_tax_rate || 0.85,
          estimatedAnnualAssetTax: okiEstimatedAnnualAssetTax,
          isFuture: false
        },
        history: limitsHistory
      },
      taxOptimization: {
        belkaSavedPln,
        potentialBelkaPln,
        exemptGainPln,
        standardGainPln,
        ikeRemaining,
        ikzeRemaining,
        advice: taxAdvice
      },
      metrics: {
        twrPct,
        xirrPct,
        realReturnPct: realReturnEffectivePct,
        realBaseLabel: xirrPct !== null ? 'na bazie XIRR' : (twrPct !== null ? 'na bazie TWR' : 'od początku'),
        cpiAnnual: effectiveCpi,
        hasCustomMonthlyCpi: inflationMonthly.length > 0,
        outsideBandCount: computedAssets.filter(a => a.outside_band).length
      },
      inflationMonthly,
      totals: {
        contributed_total: totalContributed,
        contributed_quarter: totalQuarterContrib,
        current_value: totalCurrentValue,
        value_after: totalAfterDeposit,
        return_pln: allTimeProfit,
        return_net_pln: allTimeNetProfit,
        return_pct: allTimePct,
        target_weight: totalTargetWeight,
        total_trades_buy: round2(computedAssets.filter(a => a.trade_amount > 0).reduce((s, a) => s + a.trade_amount, 0)),
        total_trades_sell: round2(computedAssets.filter(a => a.trade_amount < 0).reduce((s, a) => s + Math.abs(a.trade_amount), 0))
      },
      periods: {
        monthly: monthlyGain,
        quarterly: quarterlyGain,
        yearly: yearlyGain,
        allTime: { label: 'Od początku', profit_pln: allTimeProfit, profit_pct: allTimePct, hasData: totalContributed > 0 }
      },
      snapshots: enrichedSnapshots
    };
  }

  getFortressMetrics() {
    const accounts = this.getAccounts();
    const assetsTotal = round2(this.db.prepare('SELECT COALESCE(SUM(current_value), 0) AS s FROM investment_assets').get().s);
    const accAssets = round2(accounts.filter(a => !a.is_liability).reduce((s, a) => s + a.balance, 0));
    const totalLiabilities = round2(accounts.filter(a => a.is_liability).reduce((s, a) => s + Math.abs(a.balance), 0));
    const totalAssets = round2(accAssets + assetsTotal);
    const netWorth = round2(totalAssets - totalLiabilities);

    // Core monthly expenses average (non-FWN, excluding INWESTYCJE)
    const monthlyRows = this.db.prepare(`
      SELECT e.month, SUM(e.amount) AS s
      FROM expenses e
      JOIN categories c ON c.id = e.category_id
      WHERE e.is_fwn = 0 AND c.name != 'INWESTYCJE'
      GROUP BY e.month
    `).all();
    const avgMonthlyCore = monthlyRows.length > 0
      ? round2(monthlyRows.reduce((acc, r) => acc + Number(r.s || 0), 0) / monthlyRows.length)
      : 2500;

    // Cushion = savings + free_invest accounts (excluding ROR, FWN and liabilities)
    const cushionBalance = round2(
      accounts.filter(a => !a.is_liability && (a.type === 'savings' || a.type === 'free_invest')).reduce((s, a) => s + a.balance, 0)
    );
    const cushionTargetMonths = Number(this.getMeta('cushion_target_months', '6')) || 6;
    const cushionMonths = avgMonthlyCore > 0 ? round2(cushionBalance / avgMonthlyCore) : 0;

    // Expiring deposit / savings promos (within 30 days or past due)
    const today = new Date();
    const expiringPromos = [];
    accounts.forEach(a => {
      if (a.promo_end_date && /^\d{4}-\d{2}-\d{2}$/.test(a.promo_end_date)) {
        const [y, m, d] = a.promo_end_date.split('-').map(Number);
        const daysLeft = Math.round((new Date(y, m - 1, d) - new Date(today.getFullYear(), today.getMonth(), today.getDate())) / 86400000);
        if (daysLeft <= 30) {
          expiringPromos.push({ id: a.id, name: a.name, promo_end_date: a.promo_end_date, daysLeft });
        }
      }
    });

    return {
      totalAssets,
      totalLiabilities,
      netWorth,
      avgMonthlyCoreExpenses: avgMonthlyCore,
      cushionBalance,
      cushionMonths,
      cushionTargetMonths,
      expiringPromos
    };
  }

  getAccounts() {
    const rows = this.db.prepare('SELECT * FROM accounts ORDER BY sort_order ASC, id ASC').all();
    return rows.map(a => {
      const annualGross = round2(Number(a.balance || 0) * (Number(a.annual_rate || 0) / 100));
      const annualNet = round2(annualGross * 0.81); // 19% Belka tax
      return {
        ...a,
        balance: round2(a.balance),
        annual_rate: round2(a.annual_rate),
        annual_interest_gross: annualGross,
        annual_interest_net: annualNet,
        monthly_interest_net: round2(annualNet / 12)
      };
    });
  }

  getBudgetPlanHistory() {
    return this.db.prepare('SELECT * FROM budget_plan_history ORDER BY id DESC').all();
  }

  getMonthlyTrend() {
    const monthSet = new Set();
    this.db.prepare('SELECT DISTINCT month FROM month_settings').all().forEach(r => monthSet.add(r.month));
    this.db.prepare('SELECT DISTINCT month FROM expenses').all().forEach(r => monthSet.add(r.month));
    this.db.prepare('SELECT DISTINCT month FROM incomes').all().forEach(r => monthSet.add(r.month));
    const sorted = Array.from(monthSet).filter(m => /^\d{4}-\d{2}$/.test(m)).sort().slice(-12);
    return sorted.map(m => {
      const s = this.computeMonthSummary(m);
      return {
        month: m,
        label: s.label,
        planTotal: s.totalMonthlyPlan,
        regularSpent: s.regularWithInv,
        fwnSpent: s.fwnActualSpent,
        incomeTotal: s.incomeTotal
      };
    });
  }

  getFreshnessInfo() {
    const lastExp = this.db.prepare(`
      SELECT e.id, e.date, e.description, e.amount, e.created_at, c.name AS category_name
      FROM expenses e
      JOIN categories c ON c.id = e.category_id
      ORDER BY e.date DESC, e.id DESC
      LIMIT 1
    `).get() || null;

    const latestExpCreated = this.db.prepare('SELECT created_at FROM expenses ORDER BY created_at DESC LIMIT 1').get();
    const latestIncCreated = this.db.prepare('SELECT created_at FROM incomes ORDER BY created_at DESC LIMIT 1').get();
    const candidates = [latestExpCreated && latestExpCreated.created_at, latestIncCreated && latestIncCreated.created_at].filter(Boolean).sort();
    const lastUpdatedAt = candidates.length ? candidates[candidates.length - 1] : null;

    let daysSinceLastExpense = null;
    if (lastExp && /^\d{4}-\d{2}-\d{2}$/.test(lastExp.date)) {
      const [y, m, d] = lastExp.date.split('-').map(Number);
      const expDate = new Date(y, m - 1, d);
      const now = new Date();
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      daysSinceLastExpense = Math.round((today - expDate) / 86400000);
    }

    return {
      lastExpense: lastExp,
      lastUpdatedAt,
      daysSinceLastExpense
    };
  }

  getFboFeedCache() {
    const raw = this.getMeta('fbo_feed_cache', '[]');
    const updatedAt = this.getMeta('fbo_feed_updated_at', '');
    let items = [];
    try { items = JSON.parse(raw); } catch (_) { items = []; }
    return { items: Array.isArray(items) ? items : [], updatedAt: updatedAt || null };
  }

  saveFboFeedCache(items, fetchedAt) {
    this.setMeta('fbo_feed_cache', JSON.stringify(items || []));
    this.setMeta('fbo_feed_updated_at', fetchedAt || new Date().toISOString());
    return this.getFboFeedCache();
  }

  getMonthActivityMap() {
    const activity = {};
    const yearsSet = new Set();
    const nowYear = new Date().getFullYear();
    yearsSet.add(nowYear);

    const expRows = this.db.prepare('SELECT month, COUNT(*) AS cnt FROM expenses GROUP BY month').all();
    expRows.forEach(r => {
      if (!/^\d{4}-\d{2}$/.test(r.month)) return;
      if (!activity[r.month]) activity[r.month] = { expenses: 0, incomes: 0 };
      activity[r.month].expenses = Number(r.cnt || 0);
      yearsSet.add(Number(r.month.slice(0, 4)));
    });

    const incRows = this.db.prepare('SELECT month, COUNT(*) AS cnt FROM incomes GROUP BY month').all();
    incRows.forEach(r => {
      if (!/^\d{4}-\d{2}$/.test(r.month)) return;
      if (!activity[r.month]) activity[r.month] = { expenses: 0, incomes: 0 };
      activity[r.month].incomes = Number(r.cnt || 0);
      yearsSet.add(Number(r.month.slice(0, 4)));
    });

    return {
      activity,
      years: Array.from(yearsSet).sort((a, b) => b - a)
    };
  }

  getBudgetSuggestions(monthsCount = 3) {
    const limit = Math.max(1, Math.min(24, Number(monthsCount) || 3));
    const months = this.db.prepare('SELECT DISTINCT month FROM expenses ORDER BY month DESC LIMIT ?').all(limit).map(r => r.month);
    const categories = this.getCategories().filter(c => c.group_type === 'monthly');
    const latestMs = this.db.prepare('SELECT fwn_plan_monthly FROM month_settings ORDER BY month DESC LIMIT 1').get();
    const curFwnPlan = latestMs ? round2(latestMs.fwn_plan_monthly) : 1150;

    if (months.length === 0) {
      return { monthsAnalyzed: 0, months: [], suggestions: [] };
    }

    const placeholders = months.map(() => '?').join(',');
    const rows = this.db.prepare(`
      SELECT month, category_id, is_fwn, SUM(amount) AS total
      FROM expenses
      WHERE month IN (${placeholders})
      GROUP BY month, category_id, is_fwn
    `).all(...months);

    const suggestions = categories.map(c => {
      const perMonth = months.map(m => {
        const match = rows.find(r => r.month === m && r.category_id === c.id && r.is_fwn === 0);
        return match ? round2(match.total) : 0;
      });
      const avg = round2(perMonth.reduce((s, v) => s + v, 0) / months.length);
      const min = round2(Math.min(...perMonth));
      const max = round2(Math.max(...perMonth));
      const cur = round2(c.monthly_plan);
      const suggested = Math.round(avg / 10) * 10;
      const diff = round2(avg - cur);
      let status = 'ok';
      if (cur > 0 && avg > cur * 1.1 && Math.abs(suggested - cur) >= 10) status = 'raise';
      else if (cur > 0 && avg > 0 && avg < cur * 0.85 && Math.abs(suggested - cur) >= 10) status = 'lower';
      return {
        category_id: c.id,
        name: c.name,
        color: c.color,
        is_fwn: false,
        current_plan: cur,
        avg_spent: avg,
        min_spent: min,
        max_spent: max,
        diff,
        suggested_plan: suggested,
        status
      };
    });

    // Include FWN actual monthly average
    const fwnPerMonth = months.map(m => {
      const sum = rows.filter(r => r.month === m && r.is_fwn === 1).reduce((s, r) => s + Number(r.total || 0), 0);
      return round2(sum);
    });
    const fwnAvg = round2(fwnPerMonth.reduce((s, v) => s + v, 0) / months.length);
    const fwnSug = Math.round(fwnAvg / 10) * 10;
    suggestions.push({
      category_id: null,
      name: 'FWN (odpis miesięczny)',
      color: '#b45309',
      is_fwn: true,
      current_plan: curFwnPlan,
      avg_spent: fwnAvg,
      min_spent: round2(Math.min(...fwnPerMonth)),
      max_spent: round2(Math.max(...fwnPerMonth)),
      diff: round2(fwnAvg - curFwnPlan),
      suggested_plan: fwnSug,
      status: (fwnAvg > curFwnPlan * 1.1) ? 'raise' : (fwnAvg > 0 && fwnAvg < curFwnPlan * 0.85 ? 'lower' : 'ok')
    });

    return { monthsAnalyzed: months.length, months: months.sort(), suggestions };
  }

  getPeriodSummary(granularity = 'months', year = null) {
    const categories = this.getCategories().filter(c => c.group_type === 'monthly');
    const expRows = this.db.prepare('SELECT month, category_id, is_fwn, SUM(amount) AS total FROM expenses GROUP BY month, category_id, is_fwn').all();
    const incRows = this.db.prepare('SELECT month, SUM(amount) AS total FROM incomes GROUP BY month').all();

    const incByMonth = {};
    incRows.forEach(r => { incByMonth[r.month] = round2(r.total); });

    const allMonthsSet = new Set();
    expRows.forEach(r => { if (/^\d{4}-\d{2}$/.test(r.month)) allMonthsSet.add(r.month); });
    incRows.forEach(r => { if (/^\d{4}-\d{2}$/.test(r.month)) allMonthsSet.add(r.month); });
    const allMonths = Array.from(allMonthsSet).sort();

    if (granularity === 'quarters') {
      const targetYear = String(year || (allMonths.length ? allMonths[allMonths.length - 1].slice(0, 4) : new Date().getFullYear()));
      const cols = [1, 2, 3, 4].map(q => {
        const qMonths = [q * 3 - 2, q * 3 - 1, q * 3].map(m => `${targetYear}-${String(m).padStart(2, '0')}`);
        const byCat = {};
        categories.forEach(c => {
          byCat[c.id] = round2(expRows.filter(r => qMonths.includes(r.month) && r.category_id === c.id && r.is_fwn === 0).reduce((s, r) => s + Number(r.total), 0));
        });
        const regTotal = round2(Object.values(byCat).reduce((s, v) => s + v, 0));
        const fwnTotal = round2(expRows.filter(r => qMonths.includes(r.month) && r.is_fwn === 1).reduce((s, r) => s + Number(r.total), 0));
        const incTotal = round2(qMonths.reduce((s, m) => s + (incByMonth[m] || 0), 0));
        return { key: `${targetYear}-Q${q}`, label: `Q${q} ${targetYear}`, month: null, byCat, regularTotal: regTotal, fwnSpent: fwnTotal, incomeTotal: incTotal, diff: round2(incTotal - regTotal - fwnTotal) };
      });
      return { granularity: 'quarters', year: targetYear, categories, columns: cols };
    }

    if (granularity === 'years') {
      const years = Array.from(new Set(allMonths.map(m => m.slice(0, 4)))).sort();
      const cols = years.map(y => {
        const yMonths = allMonths.filter(m => m.startsWith(y));
        const byCat = {};
        categories.forEach(c => {
          byCat[c.id] = round2(expRows.filter(r => yMonths.includes(r.month) && r.category_id === c.id && r.is_fwn === 0).reduce((s, r) => s + Number(r.total), 0));
        });
        const regTotal = round2(Object.values(byCat).reduce((s, v) => s + v, 0));
        const fwnTotal = round2(expRows.filter(r => yMonths.includes(r.month) && r.is_fwn === 1).reduce((s, r) => s + Number(r.total), 0));
        const incTotal = round2(yMonths.reduce((s, m) => s + (incByMonth[m] || 0), 0));
        return { key: y, label: y, month: null, activeMonths: yMonths.length, byCat, regularTotal: regTotal, fwnSpent: fwnTotal, incomeTotal: incTotal, diff: round2(incTotal - regTotal - fwnTotal) };
      });
      return { granularity: 'years', categories, columns: cols };
    }

    // Default: last 6 active months
    const last6 = allMonths.slice(-6);
    const cols = last6.map(m => {
      const byCat = {};
      categories.forEach(c => {
        const match = expRows.find(r => r.month === m && r.category_id === c.id && r.is_fwn === 0);
        byCat[c.id] = match ? round2(match.total) : 0;
      });
      const regTotal = round2(Object.values(byCat).reduce((s, v) => s + v, 0));
      const fwnTotal = round2(expRows.filter(r => r.month === m && r.is_fwn === 1).reduce((s, r) => s + Number(r.total), 0));
      const incTotal = incByMonth[m] || 0;
      return { key: m, label: formatMonthLabel(m).replace(/^([A-Za-zżźćńółęąśŻŹĆĄŚĘŁÓŃ]{3})\S*\s+(\d{4})$/, '$1 $2'), month: m, byCat, regularTotal: regTotal, fwnSpent: fwnTotal, incomeTotal: incTotal, diff: round2(incTotal - regTotal - fwnTotal) };
    });
    return { granularity: 'months', categories, columns: cols };
  }

  getDefaultMonth() {
    const now = new Date();
    const nowYm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const hasNowData =
      this.db.prepare('SELECT 1 FROM expenses WHERE month = ? LIMIT 1').get(nowYm) ||
      this.db.prepare('SELECT 1 FROM incomes WHERE month = ? LIMIT 1').get(nowYm);
    if (hasNowData) return nowYm;

    if (this.getMeta('demo_data', '0') === '1') {
      const latestExp = this.db.prepare('SELECT month FROM expenses ORDER BY month DESC LIMIT 1').get();
      const latestInc = this.db.prepare('SELECT month FROM incomes ORDER BY month DESC LIMIT 1').get();
      const candidates = [latestExp && latestExp.month, latestInc && latestInc.month]
        .filter(m => /^\d{4}-\d{2}$/.test(m || ''))
        .sort();
      if (candidates.length) return candidates[candidates.length - 1];
    }
    return nowYm;
  }

  getBudgetAnomalies(month) {
    if (!/^\d{4}-\d{2}$/.test(month || '')) return [];
    const cats = this.db.prepare("SELECT id, name, color FROM categories WHERE group_type = 'monthly' ORDER BY sort_order ASC").all();
    const curRows = this.db.prepare('SELECT category_id, COALESCE(SUM(amount), 0) AS s FROM expenses WHERE month = ? GROUP BY category_id').all(month);
    const curMap = new Map(curRows.map(r => [Number(r.category_id), round2(r.s)]));

    const priorMonths = this.db.prepare('SELECT DISTINCT month FROM expenses WHERE month < ? ORDER BY month DESC LIMIT 6').all(month).map(r => r.month);
    const [yStr, mStr] = month.split('-');
    const prevYearMonth = `${Number(yStr) - 1}-${mStr}`;
    const yoyRows = this.db.prepare('SELECT category_id, COALESCE(SUM(amount), 0) AS s FROM expenses WHERE month = ? GROUP BY category_id').all(prevYearMonth);
    const yoyMap = new Map(yoyRows.map(r => [Number(r.category_id), round2(r.s)]));

    const anomalies = [];
    for (const c of cats) {
      const spent = curMap.get(Number(c.id)) || 0;
      if (spent < 30) continue;

      let avg6 = 0;
      if (priorMonths.length > 0) {
        const placeholders = priorMonths.map(() => '?').join(',');
        const hist = this.db.prepare(`SELECT month, COALESCE(SUM(amount), 0) AS s FROM expenses WHERE category_id = ? AND month IN (${placeholders}) GROUP BY month`).all(c.id, ...priorMonths);
        if (hist.length > 0) {
          avg6 = round2(hist.reduce((s, r) => s + Number(r.s), 0) / hist.length);
        }
      }
      const prevYearSpent = yoyMap.get(Number(c.id)) || 0;
      const yoyPct = prevYearSpent > 0 ? round2(((spent - prevYearSpent) / prevYearSpent) * 100) : null;
      const diffPct = avg6 > 0 ? round2(((spent - avg6) / avg6) * 100) : null;

      if ((diffPct !== null && diffPct >= 25) || (yoyPct !== null && yoyPct >= 30)) {
        anomalies.push({
          category_id: c.id,
          category_name: c.name,
          color: c.color,
          spent,
          avg6,
          diffPct,
          prevYearSpent,
          yoyPct
        });
      }
    }
    return anomalies.sort((a, b) => (b.diffPct || b.yoyPct || 0) - (a.diffPct || a.yoyPct || 0)).slice(0, 5);
  }

  getBootstrap(month, deposit = 0, mode = 'buy_only', wrapperFilter = 'all', depositTarget = 'all', horizonFilter = 'all') {
    const targetMonth = /^\d{4}-\d{2}$/.test(month || '') ? month : this.getDefaultMonth();
    const summary = this.computeMonthSummary(targetMonth);
    const anomalies = this.getBudgetAnomalies(targetMonth);
    const expenses = this.getExpenses(targetMonth);
    const incomes = this.getIncomes(targetMonth);
    const categories = this.getCategories();
    const rules = this.getRules();
    const fixedTemplates = this.getFixedTemplates();
    const months = this.getAvailableMonths(targetMonth);
    const { activity: monthActivity, years } = this.getMonthActivityMap();
    const investments = this.getInvestmentsData(deposit, mode, wrapperFilter, depositTarget, horizonFilter);
    const accounts = this.getAccounts();
    const csvProfiles = this.getCsvProfiles();
    const planHistory = this.getBudgetPlanHistory();
    const monthlyTrend = this.getMonthlyTrend();
    const freshness = this.getFreshnessInfo();
    const fortress = this.getFortressMetrics();
    const fboFeed = this.getFboFeedCache();
    const strategy = this.getStrategyAnalysis(investments, fortress);

    return {
      month: targetMonth,
      isDemo: this.getMeta('demo_data', '0') === '1',
      months,
      years,
      monthActivity,
      categories,
      rules,
      fixedTemplates,
      csvProfiles,
      summary,
      anomalies,
      expenses,
      incomes,
      investments,
      accounts,
      planHistory,
      monthlyTrend,
      freshness,
      fortress,
      strategy,
      fboFeed,
      users: this.getUsers(),
      coupleMode: this.getMeta('couple_mode', '0') === '1',
      lanPinRequired: this.getMeta('lan_pin_required', '0') === '1',
      coupleSettlement: this.getCoupleSettlement(targetMonth)
    };
  }

  getStrategyAnalysis(investments, fortress) {
    const s = investments.settings;
    const buckets = investments.horizonSummary || [];
    const targetMap = {
      fwn_short: s.strategy_horizon_fwn_pct ?? 15,
      medium_5_10: s.strategy_horizon_med_pct ?? 35,
      long_retire: s.strategy_horizon_long_pct ?? 50
    };
    const comparison = buckets.map(b => {
      const targetPct = round2(targetMap[b.key] || 0);
      const diffPct = round2(b.pct - targetPct);
      return { ...b, targetPct, diffPct };
    });

    const underweighted = [...comparison].sort((a, b) => a.diffPct - b.diffPct)[0] || null;
    const lim = investments.limits || {};
    const ikeRem = lim.ike ? lim.ike.remaining : 0;
    const ikzeRem = lim.ikze ? lim.ikze.remaining : 0;
    const okiRem = lim.oki ? lim.oki.remaining : 0;

    const orderMap = {
      ikze_ike_oki: ['ikze', 'ike', 'oki'],
      ike_ikze_oki: ['ike', 'ikze', 'oki'],
      oki_ike_ikze: ['oki', 'ike', 'ikze']
    };
    const order = orderMap[s.strategy_tax_priority] || orderMap.ikze_ike_oki;
    const remByWrapper = { ikze: ikzeRem, ike: ikeRem, oki: okiRem };
    let recommendedWrapper = order.find(w => remByWrapper[w] > 0) || 'standard';
    if (underweighted && underweighted.key === 'medium_5_10' && okiRem > 0) {
      recommendedWrapper = 'oki';
    }

    const wrapperNames = { ike: 'IKE', ikze: 'IKZE', oki: 'OKI', standard: 'Zwykłe' };
    const lines = [];
    if (fortress.cushionMonths < fortress.cushionTargetMonths) {
      lines.push(`Twoja poduszka bezpieczeństwa pokrywa teraz ${fortress.cushionMonths.toFixed(1).replace('.', ',')} z docelowych ${fortress.cushionTargetMonths} miesięcy — warto najpierw zasilić koszyk 0–2l (KO lub sub-limit OKI 25 tys. zł).`);
    } else {
      lines.push(`Poduszka bezpieczeństwa jest pełna (${fortress.cushionMonths.toFixed(1).replace('.', ',')} mies.) — możesz spokojnie kierować nadwyżki w dłuższe horyzonty.`);
    }
    if (underweighted && underweighted.diffPct < -2) {
      lines.push(`Największą niedowagę względem Twojego planu ma koszyk „${underweighted.label}” (${underweighted.pct.toFixed(1).replace('.', ',')}% wobec celu ${underweighted.targetPct.toFixed(1).replace('.', ',')}%).`);
    } else {
      lines.push('Proporcje Twoich koszyków czasowych są blisko założeń planu.');
    }
    lines.push(`Automat sugeruje kierować najbliższą wpłatę na konto ${wrapperNames[recommendedWrapper]} (wolne limity: IKZE ${ikzeRem.toFixed(0)} zł, IKE ${ikeRem.toFixed(0)} zł, OKI ${okiRem.toFixed(0)} zł).`);

    return {
      manifest: s.strategy_manifest,
      taxPriority: s.strategy_tax_priority,
      comparison,
      underweightedHorizon: underweighted ? underweighted.key : 'all',
      recommendedWrapper,
      narrativeLines: lines
    };
  }

  // --- USERS, PIN & COUPLE SETTLEMENT ---
  _hashPin(pin) {
    const clean = String(pin || '').trim();
    if (!clean) return '';
    return crypto.createHash('sha256').update(`budzet_pin:${clean}`).digest('hex');
  }

  getUsers() {
    return this.db.prepare("SELECT id, name, color, (pin_hash != '') AS hasPin FROM users ORDER BY id ASC").all()
      .map(u => ({ id: u.id, name: u.name, color: u.color, hasPin: !!u.hasPin }));
  }

  hasAnyPin() {
    const row = this.db.prepare("SELECT COUNT(*) AS c FROM users WHERE pin_hash != ''").get();
    return Number(row && row.c) > 0;
  }

  saveUser({ id = null, name, pin = undefined, color = '#3b82f6' }) {
    const safeName = String(name || '').trim();
    if (!safeName) throw new Error('Podaj imię lub nazwę profilu.');
    const safeColor = /^#[0-9a-fA-F]{6}$/.test(color || '') ? color : '#3b82f6';
    if (id) {
      const existing = this.db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id));
      if (!existing) throw new Error('Nie znaleziono profilu.');
      const nextPinHash = pin === undefined ? existing.pin_hash : (String(pin).trim() ? this._hashPin(pin) : '');
      this.db.prepare('UPDATE users SET name = ?, color = ?, pin_hash = ? WHERE id = ?')
        .run(safeName, safeColor, nextPinHash, Number(id));
      return this.getUsers().find(u => u.id === Number(id));
    }
    const pinHash = pin ? this._hashPin(pin) : '';
    const res = this.db.prepare('INSERT INTO users (name, pin_hash, color) VALUES (?, ?, ?)').run(safeName, pinHash, safeColor);
    return this.getUsers().find(u => u.id === Number(res.lastInsertRowid));
  }

  deleteUser(id) {
    const uid = Number(id);
    this.runInTransaction(() => {
      this.db.prepare('UPDATE expenses SET owner_id = NULL WHERE owner_id = ?').run(uid);
      this.db.prepare('UPDATE incomes SET owner_id = NULL WHERE owner_id = ?').run(uid);
      this.db.prepare('DELETE FROM users WHERE id = ?').run(uid);
    });
  }

  verifyPin(pin) {
    const hash = this._hashPin(pin);
    if (!hash) return null;
    const u = this.db.prepare('SELECT id, name, color FROM users WHERE pin_hash = ? LIMIT 1').get(hash);
    return u ? { id: u.id, name: u.name, color: u.color } : null;
  }

  getCoupleSettlement(month) {
    const users = this.getUsers();
    if (users.length < 2 || !/^\d{4}-\d{2}$/.test(month || '')) return null;
    const [u1, u2] = users;
    const expRows = this.db.prepare('SELECT owner_id, is_shared, amount FROM expenses WHERE month = ?').all(month);
    const incRows = this.db.prepare('SELECT owner_id, amount FROM incomes WHERE month = ?').all(month);

    let sharedTotal = 0;
    const paidShared = { [u1.id]: 0, [u2.id]: 0 };
    const paidPrivate = { [u1.id]: 0, [u2.id]: 0 };
    for (const e of expRows) {
      const amt = Number(e.amount || 0);
      const oid = Number(e.owner_id);
      if (Number(e.is_shared) === 0) {
        if (oid === u1.id || oid === u2.id) paidPrivate[oid] = round2(paidPrivate[oid] + amt);
      } else {
        sharedTotal = round2(sharedTotal + amt);
        if (oid === u1.id || oid === u2.id) paidShared[oid] = round2(paidShared[oid] + amt);
      }
    }

    const incByUser = { [u1.id]: 0, [u2.id]: 0 };
    for (const i of incRows) {
      const oid = Number(i.owner_id);
      if (oid === u1.id || oid === u2.id) incByUser[oid] = round2(incByUser[oid] + Number(i.amount || 0));
    }

    const half = round2(sharedTotal / 2);
    const diff5050 = round2(paidShared[u1.id] - half);
    const totInc = round2(incByUser[u1.id] + incByUser[u2.id]);
    const ratio1 = totInc > 0 ? incByUser[u1.id] / totInc : 0.5;
    const fair1 = round2(sharedTotal * ratio1);
    const diffProp = round2(paidShared[u1.id] - fair1);

    const formatTransfer = (diffVal) => {
      if (Math.abs(diffVal) < 0.01) return { from: null, to: null, amount: 0, text: 'Rozliczeni na zero' };
      if (diffVal > 0) return { from: u2.name, to: u1.name, amount: diffVal, text: `${u2.name} dopłaca ${u1.name}` };
      return { from: u1.name, to: u2.name, amount: Math.abs(diffVal), text: `${u1.name} dopłaca ${u2.name}` };
    };

    return {
      users: [u1, u2].map(u => ({
        ...u,
        paidShared: paidShared[u.id],
        paidPrivate: paidPrivate[u.id],
        income: incByUser[u.id]
      })),
      sharedTotal,
      split5050: formatTransfer(diff5050),
      splitProportional: formatTransfer(diffProp),
      ratio1Pct: round2(ratio1 * 100)
    };
  }

  // --- MUTATIONS ---
  addExpense({ month, date, description, amount, category_id, is_fwn, split_group_id = null, source = 'manual', import_hash = null, owner_id = null, is_shared = 1 }) {
    const numAmount = round2(amount);
    if (!Number.isFinite(numAmount) || numAmount <= 0) throw new Error('Nieprawidłowa kwota wydatku.');
    const safeDesc = String(description || '').trim();
    if (!safeDesc) throw new Error('Podaj uzasadnienie wydatku.');
    const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : `${month}-01`;
    const safeMonth = safeDate.slice(0, 7);
    const cat = this.db.prepare('SELECT * FROM categories WHERE id = ?').get(Number(category_id));
    if (!cat) throw new Error('Wybrana kategoria nie istnieje.');
    const fwnFlag = is_fwn !== undefined ? (is_fwn ? 1 : 0) : (cat.group_type === 'fwn' ? 1 : 0);
    const sharedFlag = is_shared === 0 || is_shared === false ? 0 : 1;
    const ownerVal = owner_id ? Number(owner_id) : null;
    const hash = import_hash || makeImportHash(safeDate, numAmount, safeDesc);

    const res = this.db.prepare(`
      INSERT INTO expenses (month, date, description, amount, category_id, is_fwn, split_group_id, source, import_hash, owner_id, is_shared)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(safeMonth, safeDate, safeDesc, numAmount, cat.id, fwnFlag, split_group_id, source, hash, ownerVal, sharedFlag);
    return this.db.prepare(`
      SELECT e.*, c.name AS category_name, c.color AS category_color
      FROM expenses e JOIN categories c ON c.id = e.category_id WHERE e.id = ?
    `).get(res.lastInsertRowid);
  }

  updateExpense(id, payload) {
    const existing = this.db.prepare('SELECT * FROM expenses WHERE id = ?').get(Number(id));
    if (!existing) throw new Error('Nie znaleziono wydatku.');
    const amount = payload.amount !== undefined ? round2(payload.amount) : existing.amount;
    if (!Number.isFinite(amount) || amount <= 0) throw new Error('Nieprawidłowa kwota.');
    const date = /^\d{4}-\d{2}-\d{2}$/.test(payload.date || '') ? payload.date : existing.date;
    const month = date.slice(0, 7);
    const desc = payload.description !== undefined ? String(payload.description).trim() : existing.description;
    if (!desc) throw new Error('Uzasadnienie nie może być puste.');
    const catId = payload.category_id !== undefined ? Number(payload.category_id) : existing.category_id;
    const cat = this.db.prepare('SELECT * FROM categories WHERE id = ?').get(catId);
    if (!cat) throw new Error('Nieprawidłowa kategoria.');
    const isFwn = payload.is_fwn !== undefined ? (payload.is_fwn ? 1 : 0) : existing.is_fwn;
    const isShared = payload.is_shared !== undefined ? (payload.is_shared ? 1 : 0) : existing.is_shared;
    const ownerId = payload.owner_id !== undefined ? (payload.owner_id ? Number(payload.owner_id) : null) : existing.owner_id;

    this.db.prepare(`
      UPDATE expenses SET month = ?, date = ?, description = ?, amount = ?, category_id = ?, is_fwn = ?, is_shared = ?, owner_id = ?
      WHERE id = ?
    `).run(month, date, desc, amount, catId, isFwn, isShared, ownerId, Number(id));
    return this.db.prepare('SELECT * FROM expenses WHERE id = ?').get(Number(id));
  }

  deleteExpense(id) {
    this.db.prepare('DELETE FROM expenses WHERE id = ?').run(Number(id));
  }

  saveSplitExpense({ totalAmount, date, baseDescription, replaceExpenseId = null, existingGroupId = null, items }) {
    const total = round2(totalAmount);
    if (!Number.isFinite(total) || total <= 0) throw new Error('Podaj poprawną kwotę całkowitą paragonu.');
    if (!Array.isArray(items) || items.length < 2) throw new Error('Rozbicie paragonu wymaga co najmniej 2 pozycji.');

    const cleanItems = items.map(it => ({
      description: String(it.description || baseDescription || '').trim(),
      amount: round2(it.amount),
      category_id: Number(it.category_id),
      is_fwn: it.is_fwn ? 1 : 0
    }));

    if (cleanItems.some(it => !it.description || !Number.isFinite(it.amount) || it.amount <= 0)) {
      throw new Error('Każda część paragonu musi mieć opis i kwotę większą od 0.');
    }

    const sum = round2(cleanItems.reduce((s, it) => s + it.amount, 0));
    if (Math.abs(sum - total) > 0.01) {
      throw new Error(`Suma części (${sum.toFixed(2)} zł) nie zgadza się z kwotą paragonu (${total.toFixed(2)} zł).`);
    }

    const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : new Date().toISOString().slice(0, 10);
    const month = safeDate.slice(0, 7);
    const groupId = existingGroupId || `split_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

    return this.runInTransaction(() => {
      if (existingGroupId) {
        this.db.prepare('DELETE FROM expenses WHERE split_group_id = ?').run(existingGroupId);
      } else if (replaceExpenseId) {
        this.db.prepare('DELETE FROM expenses WHERE id = ?').run(Number(replaceExpenseId));
      }

      const created = [];
      for (const it of cleanItems) {
        created.push(this.addExpense({
          month,
          date: safeDate,
          description: it.description,
          amount: it.amount,
          category_id: it.category_id,
          is_fwn: it.is_fwn,
          split_group_id: groupId,
          source: 'split'
        }));
      }
      return { groupId, created };
    });
  }

  applyFixedTemplates(month) {
    const templates = this.getFixedTemplates();
    if (!templates.length) return { added: 0 };
    const existing = this.getExpenses(month);
    let added = 0;

    this.runInTransaction(() => {
      for (const tpl of templates) {
        const exists = existing.some(e => e.description.trim().toLowerCase() === tpl.description.trim().toLowerCase());
        if (!exists) {
          const day = String(Math.min(28, Math.max(1, Number(tpl.day_of_month) || 1))).padStart(2, '0');
          this.addExpense({
            month,
            date: `${month}-${day}`,
            description: tpl.description,
            amount: tpl.amount,
            category_id: tpl.category_id,
            is_fwn: tpl.is_fwn,
            source: 'fixed'
          });
          added++;
        }
      }
    });
    return { added };
  }

  addIncome({ month, date, source, amount, import_hash = null, owner_id = null }) {
    const num = round2(amount);
    if (!Number.isFinite(num) || num <= 0) throw new Error('Nieprawidłowa kwota przychodu.');
    const safeSrc = String(source || '').trim();
    if (!safeSrc) throw new Error('Podaj źródło przychodu.');
    const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : `${month}-01`;
    const safeMonth = safeDate.slice(0, 7);
    const hash = import_hash || makeImportHash(safeDate, num, safeSrc);
    const ownerVal = owner_id ? Number(owner_id) : null;
    const res = this.db.prepare(
      'INSERT INTO incomes (month, date, source, amount, import_hash, owner_id) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(safeMonth, safeDate, safeSrc, num, hash, ownerVal);
    return this.db.prepare('SELECT * FROM incomes WHERE id = ?').get(res.lastInsertRowid);
  }

  deleteIncome(id) {
    this.db.prepare('DELETE FROM incomes WHERE id = ?').run(Number(id));
  }

  updateMonthSettings(month, payload) {
    const existing = this.ensureMonthSettings(month);
    const startBalance = payload.start_balance !== undefined ? round2(payload.start_balance) : existing.start_balance;
    const prevFwn = payload.prev_fwn_balance !== undefined ? round2(payload.prev_fwn_balance) : existing.prev_fwn_balance;
    const fwnPlan = payload.fwn_plan_monthly !== undefined ? round2(payload.fwn_plan_monthly) : existing.fwn_plan_monthly;
    const splitPct = payload.surplus_fwn_pct !== undefined
      ? Math.max(0, Math.min(100, Number(payload.surplus_fwn_pct)))
      : existing.surplus_fwn_pct;
    const fwnDone = payload.fwn_transfer_done !== undefined ? (payload.fwn_transfer_done ? 1 : 0) : existing.fwn_transfer_done;
    const invDone = payload.invest_transfer_done !== undefined ? (payload.invest_transfer_done ? 1 : 0) : existing.invest_transfer_done;
    const notes = payload.notes !== undefined ? String(payload.notes) : existing.notes;

    this.db.prepare(`
      UPDATE month_settings
      SET start_balance = ?, prev_fwn_balance = ?, fwn_plan_monthly = ?, surplus_fwn_pct = ?,
          fwn_transfer_done = ?, invest_transfer_done = ?, notes = ?
      WHERE month = ?
    `).run(startBalance, prevFwn, fwnPlan, splitPct, fwnDone, invDone, notes, month);
    return this.computeMonthSummary(month);
  }

  executeMonthTransfers(month, target) {
    return this.runInTransaction(() => {
      const summary = this.computeMonthSummary(month);
      if (target === 'fwn' && !summary.settings.fwn_transfer_done) {
        const fwnAcc = this.db.prepare("SELECT * FROM accounts WHERE type = 'fwn' LIMIT 1").get();
        if (fwnAcc) {
          this.db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(
            round2(fwnAcc.balance + summary.fwnTransferNetIfPaidFromRor), fwnAcc.id
          );
        }
        this.db.prepare('UPDATE month_settings SET fwn_transfer_done = 1 WHERE month = ?').run(month);
      } else if (target === 'invest' && !summary.settings.invest_transfer_done) {
        const invAcc = this.db.prepare("SELECT * FROM accounts WHERE type = 'free_invest' LIMIT 1").get();
        if (invAcc) {
          this.db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(
            round2(invAcc.balance + summary.totalInvestRecommended), invAcc.id
          );
        }
        this.db.prepare('UPDATE month_settings SET invest_transfer_done = 1 WHERE month = ?').run(month);
      }
      return this.computeMonthSummary(month);
    });
  }

  transferFwnExcessToCushion(month, amount = null) {
    return this.runInTransaction(() => {
      const summary = this.computeMonthSummary(month);
      const amt = round2(amount !== null && amount !== undefined ? amount : summary.fwnExcessToCushion);
      if (!Number.isFinite(amt) || amt <= 0) throw new Error('Brak nadmiaru FWN do przeniesienia.');
      const fwnAcc = this.db.prepare("SELECT * FROM accounts WHERE type = 'fwn' LIMIT 1").get();
      const savAcc = this.db.prepare("SELECT * FROM accounts WHERE type = 'savings' LIMIT 1").get();
      if (fwnAcc) {
        this.db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(round2(Math.max(0, fwnAcc.balance - amt)), fwnAcc.id);
      }
      if (savAcc) {
        this.db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(round2(savAcc.balance + amt), savAcc.id);
      }
      const ms = this.ensureMonthSettings(month);
      this.db.prepare('UPDATE month_settings SET prev_fwn_balance = ? WHERE month = ?')
        .run(round2(Math.max(0, Number(ms.prev_fwn_balance || 0) - amt)), month);
      return this.computeMonthSummary(month);
    });
  }

  updateCategory(id, payload) {
    const existing = this.db.prepare('SELECT * FROM categories WHERE id = ?').get(Number(id));
    if (!existing) throw new Error('Nie znaleziono kategorii.');
    const plan = payload.monthly_plan !== undefined ? round2(payload.monthly_plan) : existing.monthly_plan;
    const color = payload.color !== undefined ? String(payload.color) : existing.color;
    this.db.prepare('UPDATE categories SET monthly_plan = ?, color = ? WHERE id = ?').run(plan, color, Number(id));
    if (existing.group_type === 'monthly' && Math.abs(plan - Number(existing.monthly_plan)) > 0.005) {
      const m = /^\d{4}-\d{2}$/.test(payload.effective_month || '') ? payload.effective_month : this._latestMonthKey();
      const totalAfter = this._computeCurrentTotalPlan(m);
      this.db.prepare(`
        INSERT INTO budget_plan_history (effective_month, category_name, old_plan, new_plan, total_plan_after, reason)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(m, existing.name, round2(existing.monthly_plan), plan, totalAfter, String(payload.reason || 'Zmiana limitu kategorii'));
    }
  }

  _latestMonthKey() {
    const row = this.db.prepare('SELECT month FROM month_settings ORDER BY month DESC LIMIT 1').get();
    if (row && row.month) return row.month;
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }

  _computeCurrentTotalPlan(month) {
    const catSum = round2(
      this.db.prepare("SELECT COALESCE(SUM(monthly_plan), 0) AS s FROM categories WHERE group_type = 'monthly'").get().s
    );
    const ms = this.db.prepare('SELECT fwn_plan_monthly FROM month_settings WHERE month = ?').get(month);
    const fwnPlan = ms ? round2(ms.fwn_plan_monthly) : 1150;
    return round2(catSum + fwnPlan);
  }

  updateBudgetPlansBulk({ month, reason = '', plans = [], fwn_plan_monthly = undefined }) {
    const targetMonth = /^\d{4}-\d{2}$/.test(month || '') ? month : this._latestMonthKey();
    const cleanReason = String(reason || '').trim() || 'Dostosowanie norm budżetu';
    return this.runInTransaction(() => {
      const ms = this.ensureMonthSettings(targetMonth);
      const changes = [];
      for (const p of plans) {
        const cat = this.db.prepare("SELECT * FROM categories WHERE id = ? AND group_type = 'monthly'").get(Number(p.id));
        if (!cat) continue;
        const newVal = round2(p.monthly_plan);
        if (!Number.isFinite(newVal) || newVal < 0) continue;
        if (Math.abs(newVal - Number(cat.monthly_plan)) > 0.005) {
          this.db.prepare('UPDATE categories SET monthly_plan = ? WHERE id = ?').run(newVal, cat.id);
          changes.push({ name: cat.name, old_plan: round2(cat.monthly_plan), new_plan: newVal });
        }
      }
      if (fwn_plan_monthly !== undefined) {
        const newFwn = round2(fwn_plan_monthly);
        if (Number.isFinite(newFwn) && newFwn >= 0 && Math.abs(newFwn - Number(ms.fwn_plan_monthly)) > 0.005) {
          this.db.prepare('UPDATE month_settings SET fwn_plan_monthly = ? WHERE month = ?').run(newFwn, targetMonth);
          changes.push({ name: 'FWN (odpis miesięczny)', old_plan: round2(ms.fwn_plan_monthly), new_plan: newFwn });
        }
      }
      const totalAfter = this._computeCurrentTotalPlan(targetMonth);
      const ins = this.db.prepare(`
        INSERT INTO budget_plan_history (effective_month, category_name, old_plan, new_plan, total_plan_after, reason)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const ch of changes) {
        ins.run(targetMonth, ch.name, ch.old_plan, ch.new_plan, totalAfter, cleanReason);
      }
      return { changedCount: changes.length, total_plan_after: totalAfter };
    });
  }

  addCategory({ name, group_type, monthly_plan, color }) {
    const safeName = String(name || '').trim();
    if (!safeName) throw new Error('Podaj nazwę kategorii.');
    const gt = group_type === 'fwn' ? 'fwn' : 'monthly';
    const plan = gt === 'monthly' ? round2(monthly_plan || 0) : 0;
    const res = this.db.prepare(
      'INSERT INTO categories (name, group_type, monthly_plan, color, sort_order) VALUES (?, ?, ?, ?, 99)'
    ).run(safeName, gt, plan, color || '#64748b');
    return this.db.prepare('SELECT * FROM categories WHERE id = ?').get(res.lastInsertRowid);
  }

  addRule({ keyword, category_id, is_fwn }) {
    const kw = String(keyword || '').trim().toLowerCase();
    if (!kw) throw new Error('Podaj słowo kluczowe.');
    const cat = this.db.prepare('SELECT * FROM categories WHERE id = ?').get(Number(category_id));
    if (!cat) throw new Error('Nieprawidłowa kategoria.');
    const fwn = is_fwn !== undefined ? (is_fwn ? 1 : 0) : (cat.group_type === 'fwn' ? 1 : 0);
    this.db.prepare(
      'INSERT INTO rules (keyword, category_id, is_fwn) VALUES (?, ?, ?) ON CONFLICT(keyword) DO UPDATE SET category_id = excluded.category_id, is_fwn = excluded.is_fwn'
    ).run(kw, cat.id, fwn);
  }

  deleteRule(id) {
    this.db.prepare('DELETE FROM rules WHERE id = ?').run(Number(id));
  }

  addFixedTemplate({ description, amount, category_id, is_fwn, day_of_month }) {
    const desc = String(description || '').trim();
    const num = round2(amount);
    if (!desc || !Number.isFinite(num) || num <= 0) throw new Error('Podaj poprawny opis i kwotę.');
    const cat = this.db.prepare('SELECT * FROM categories WHERE id = ?').get(Number(category_id));
    if (!cat) throw new Error('Nieprawidłowa kategoria.');
    const day = Math.min(28, Math.max(1, Number(day_of_month) || 1));
    this.db.prepare(
      'INSERT INTO fixed_templates (description, amount, category_id, is_fwn, day_of_month) VALUES (?, ?, ?, ?, ?)'
    ).run(desc, num, cat.id, is_fwn ? 1 : 0, day);
  }

  deleteFixedTemplate(id) {
    this.db.prepare('DELETE FROM fixed_templates WHERE id = ?').run(Number(id));
  }

  // --- INVESTMENTS MUTATIONS ---
  addAsset({ name, color, contributed_total, contributed_quarter, current_value, target_weight, account_wrapper = 'standard', asset_kind = 'equity_pl', pl_share_pct = 100, horizon = null }) {
    const safeName = String(name || '').trim();
    if (!safeName) throw new Error('Podaj nazwę klasy aktywów.');
    const wrap = ['standard', 'ike', 'ikze', 'oki'].includes(account_wrapper) ? account_wrapper : 'standard';
    const validKinds = ['equity_pl', 'etf_pl', 'bonds_corp', 'bonds_treasury', 'savings', 'equity_foreign'];
    const kind = validKinds.includes(asset_kind) ? asset_kind : 'equity_pl';
    const plPct = Math.max(0, Math.min(100, round2(pl_share_pct ?? 100)));
    const validHorizons = ['fwn_short', 'medium_5_10', 'long_retire'];
    const hor = validHorizons.includes(horizon) ? horizon : ((wrap === 'ike' || wrap === 'ikze') ? 'long_retire' : (kind === 'savings' || kind === 'bonds_treasury') ? 'fwn_short' : 'medium_5_10');
    const dup = this.db.prepare(
      'SELECT id FROM investment_assets WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND account_wrapper = ?'
    ).get(safeName, wrap);
    if (dup) {
      throw new Error('Ta klasa aktywów już istnieje na wybranym koncie. Wybierz inny typ konta (np. IKE, IKZE lub OKI) albo edytuj istniejący wiersz.');
    }
    const res = this.db.prepare(`
      INSERT INTO investment_assets (name, color, contributed_total, contributed_quarter, current_value, target_weight, account_wrapper, asset_kind, pl_share_pct, horizon, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 99)
    `).run(
      safeName,
      color || '#3b82f6',
      round2(contributed_total || 0),
      round2(contributed_quarter || 0),
      round2(current_value || 0),
      round2(target_weight || 0),
      wrap,
      kind,
      plPct,
      hor
    );
    return this.db.prepare('SELECT * FROM investment_assets WHERE id = ?').get(res.lastInsertRowid);
  }

  updateAsset(id, payload) {
    const a = this.db.prepare('SELECT * FROM investment_assets WHERE id = ?').get(Number(id));
    if (!a) throw new Error('Nie znaleziono klasy aktywów.');
    const name = payload.name !== undefined ? String(payload.name).trim() : a.name;
    const color = payload.color !== undefined ? String(payload.color) : a.color;
    const ct = payload.contributed_total !== undefined ? round2(payload.contributed_total) : a.contributed_total;
    const cq = payload.contributed_quarter !== undefined ? round2(payload.contributed_quarter) : a.contributed_quarter;
    const cv = payload.current_value !== undefined ? round2(payload.current_value) : a.current_value;
    const tw = payload.target_weight !== undefined ? round2(payload.target_weight) : a.target_weight;
    const wrap = (payload.account_wrapper && ['standard', 'ike', 'ikze', 'oki'].includes(payload.account_wrapper))
      ? payload.account_wrapper
      : (a.account_wrapper || 'standard');
    const validKinds = ['equity_pl', 'etf_pl', 'bonds_corp', 'bonds_treasury', 'savings', 'equity_foreign'];
    const kind = (payload.asset_kind && validKinds.includes(payload.asset_kind)) ? payload.asset_kind : (a.asset_kind || 'equity_pl');
    const plPct = payload.pl_share_pct !== undefined ? Math.max(0, Math.min(100, round2(payload.pl_share_pct))) : (a.pl_share_pct ?? 100);
    const validHorizons = ['fwn_short', 'medium_5_10', 'long_retire'];
    const hor = (payload.horizon && validHorizons.includes(payload.horizon)) ? payload.horizon : (a.horizon || 'medium_5_10');
    const dup = this.db.prepare(
      'SELECT id FROM investment_assets WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND account_wrapper = ? AND id != ?'
    ).get(name, wrap, Number(id));
    if (dup) {
      throw new Error('Ta klasa aktywów już istnieje na wybranym koncie. Wybierz inny typ konta (np. IKE, IKZE lub OKI) albo edytuj istniejący wiersz.');
    }
    this.db.prepare(`
      UPDATE investment_assets
      SET name = ?, color = ?, contributed_total = ?, contributed_quarter = ?, current_value = ?, target_weight = ?, account_wrapper = ?, asset_kind = ?, pl_share_pct = ?, horizon = ?
      WHERE id = ?
    `).run(name, color, ct, cq, cv, tw, wrap, kind, plPct, hor, Number(id));
  }

  addInvestmentTransaction({ date, asset_id, tx_type, amount, note = '' }) {
    const num = round2(amount);
    if (!Number.isFinite(num) || num <= 0) throw new Error('Podaj poprawną kwotę operacji.');
    if (!['buy', 'sell', 'dividend', 'interest'].includes(tx_type)) throw new Error('Nieprawidłowy typ operacji.');
    const a = this.db.prepare('SELECT * FROM investment_assets WHERE id = ?').get(Number(asset_id));
    if (!a) throw new Error('Wybrana klasa aktywów nie istnieje.');
    const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : new Date().toISOString().slice(0, 10);
    const wrap = a.account_wrapper || 'standard';

    return this.runInTransaction(() => {
      const res = this.db.prepare(`
        INSERT INTO investment_transactions (date, asset_id, tx_type, amount, wrapper, note)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(safeDate, a.id, tx_type, num, wrap, String(note || ''));

      if (tx_type === 'buy') {
        this.db.prepare('UPDATE investment_assets SET contributed_total = ?, contributed_quarter = ?, current_value = ? WHERE id = ?')
          .run(round2(a.contributed_total + num), round2(a.contributed_quarter + num), round2(a.current_value + num), a.id);
      } else if (tx_type === 'sell') {
        const ratio = a.current_value > 0 ? Math.max(0, 1 - num / a.current_value) : 0;
        this.db.prepare('UPDATE investment_assets SET contributed_total = ?, current_value = ? WHERE id = ?')
          .run(round2(a.contributed_total * ratio), round2(Math.max(0, a.current_value - num)), a.id);
      } else {
        // dividend / interest increases current value without increasing own contribution
        this.db.prepare('UPDATE investment_assets SET current_value = ? WHERE id = ?')
          .run(round2(a.current_value + num), a.id);
      }
      return { id: res.lastInsertRowid };
    });
  }

  deleteInvestmentTransaction(id) {
    this.db.prepare('DELETE FROM investment_transactions WHERE id = ?').run(Number(id));
  }

  recordAssetReadings({ date, readings = [], saveSnapshotMonth = null }) {
    const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : new Date().toISOString().slice(0, 10);
    return this.runInTransaction(() => {
      let updatedCount = 0;
      let txCount = 0;
      for (const r of readings) {
        const a = this.db.prepare('SELECT * FROM investment_assets WHERE id = ?').get(Number(r.asset_id));
        if (!a) continue;
        const depositAmt = round2(r.deposit || 0);
        if (depositAmt > 0) {
          this.addInvestmentTransaction({
            date: safeDate,
            asset_id: a.id,
            tx_type: 'buy',
            amount: depositAmt,
            note: String(r.note || 'Wpłata przy odczycie')
          });
          txCount++;
        }
        if (r.current_value !== undefined && r.current_value !== null && r.current_value !== '') {
          const val = round2(r.current_value);
          if (Number.isFinite(val) && val >= 0) {
            this.db.prepare('UPDATE investment_assets SET current_value = ? WHERE id = ?').run(val, a.id);
            updatedCount++;
          }
        }
      }
      if (saveSnapshotMonth && /^\d{4}-\d{2}$/.test(saveSnapshotMonth)) {
        const after = this.getInvestmentsData(0, 'buy_only');
        this.saveSnapshot({
          month: saveSnapshotMonth,
          total_value: after.totals.current_value,
          total_contributed: after.totals.contributed_total,
          note: 'Odczyt z kont inwestycyjnych'
        });
      }
      return { updatedCount, txCount };
    });
  }

  deleteAsset(id) {
    this.db.prepare('DELETE FROM investment_assets WHERE id = ?').run(Number(id));
  }

  applyRebalance(deposit, mode, saveSnapshotMonth = null) {
    return this.runInTransaction(() => {
      const inv = this.getInvestmentsData(deposit, mode);
      const upd = this.db.prepare(`
        UPDATE investment_assets
        SET contributed_total = ?, contributed_quarter = ?, current_value = ?
        WHERE id = ?
      `);
      for (const a of inv.assets) {
        if (Math.abs(a.trade_amount) > 0) {
          upd.run(
            round2(a.contributed_total + a.trade_amount),
            round2(a.contributed_quarter + a.trade_amount),
            round2(a.current_value + a.trade_amount),
            a.id
          );
        }
      }
      if (saveSnapshotMonth && /^\d{4}-\d{2}$/.test(saveSnapshotMonth)) {
        const after = this.getInvestmentsData(0, 'buy_only');
        this.saveSnapshot({
          month: saveSnapshotMonth,
          total_value: after.totals.current_value,
          total_contributed: after.totals.contributed_total,
          note: 'Zapisano po rebalancingu'
        });
      }
      return this.getInvestmentsData(0, mode);
    });
  }

  saveSnapshot({ month, total_value, total_contributed, note = '' }) {
    if (!/^\d{4}-\d{2}$/.test(month || '')) throw new Error('Podaj miesiąc w formacie RRRR-MM.');
    this.db.prepare(`
      INSERT INTO investment_snapshots (month, total_value, total_contributed, note)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(month) DO UPDATE SET total_value = excluded.total_value, total_contributed = excluded.total_contributed, note = excluded.note
    `).run(month, round2(total_value), round2(total_contributed), String(note || ''));
  }

  deleteSnapshot(id) {
    this.db.prepare('DELETE FROM investment_snapshots WHERE id = ?').run(Number(id));
  }

  // --- ACCOUNTS ---
  addAccount({ name, type = 'bank', balance = 0, annual_rate = 0, note = '', color = '#3b82f6', is_liability = 0, promo_end_date = '' }) {
    const safeName = String(name || '').trim();
    if (!safeName) throw new Error('Podaj nazwę konta.');
    this.db.prepare(
      'INSERT INTO accounts (name, type, balance, annual_rate, note, color, is_liability, promo_end_date, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 99)'
    ).run(safeName, type, round2(balance), round2(annual_rate), String(note || ''), color, is_liability ? 1 : 0, String(promo_end_date || ''));
  }

  updateAccount(id, payload) {
    const a = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(Number(id));
    if (!a) throw new Error('Nie znaleziono konta.');
    this.db.prepare(`
      UPDATE accounts SET name = ?, balance = ?, annual_rate = ?, note = ?, is_liability = ?, promo_end_date = ? WHERE id = ?
    `).run(
      payload.name !== undefined ? String(payload.name).trim() : a.name,
      payload.balance !== undefined ? round2(payload.balance) : a.balance,
      payload.annual_rate !== undefined ? round2(payload.annual_rate) : a.annual_rate,
      payload.note !== undefined ? String(payload.note) : a.note,
      payload.is_liability !== undefined ? (payload.is_liability ? 1 : 0) : (a.is_liability ? 1 : 0),
      payload.promo_end_date !== undefined ? String(payload.promo_end_date || '') : (a.promo_end_date || ''),
      Number(id)
    );
  }

  deleteAccount(id) {
    this.db.prepare('DELETE FROM accounts WHERE id = ?').run(Number(id));
  }

  // --- MONTHLY INFLATION ---
  ensureDefaultInflation() {
    // Official Poland CPI (analogiczny miesiac roku poprzedniego = 100), 2021-10 .. 2026-11
    const indices = [
      106.8, 107.8, 108.6,
      109.4, 108.5, 111.0, 112.4, 113.9, 115.5, 115.6, 116.1, 117.2, 117.9, 117.5, 116.6,
      116.6, 118.4, 116.1, 114.7, 113.0, 111.5, 110.8, 110.1, 108.2, 106.6, 106.6, 106.2,
      103.7, 102.8, 102.0, 102.4, 102.5, 102.6, 104.2, 104.3, 104.9, 105.0, 104.7, 104.7,
      104.9, 104.9, 104.9, 104.3, 104.0, 104.1, 103.1, 102.9, 102.9, 102.8, 102.5, 102.4,
      102.1, 102.1, 103.0, 103.2, 103.1, 102.5, 103.0, 103.4, 104.1, 103.5, 103.1
    ];
    const stmt = this.db.prepare('INSERT OR IGNORE INTO inflation_monthly (month, cpi_yoy_pct, note) VALUES (?, ?, ?)');
    this.runInTransaction(() => {
      let y = 2021;
      let m = 10;
      for (const idxVal of indices) {
        const ym = `${y}-${String(m).padStart(2, '0')}`;
        stmt.run(ym, round2(idxVal - 100), 'GUS');
        m++;
        if (m > 12) { m = 1; y++; }
      }
    });
  }

  _normalizeCpiValue(raw) {
    const cleaned = String(raw || '').replace(/%/g, '').replace(/\s+/g, '').replace(',', '.');
    const num = Number(cleaned);
    if (!Number.isFinite(num)) return NaN;
    // GUS format (rok poprzedni = 100): e.g. 103.1 -> +3.1%, 99.5 -> -0.5%
    if (num >= 50 && num <= 200) return round2(num - 100);
    return round2(num);
  }

  getMonthlyInflation() {
    return this.db.prepare('SELECT month, cpi_yoy_pct, note FROM inflation_monthly ORDER BY month DESC').all();
  }

  upsertMonthlyInflation({ month, cpi_yoy_pct, note = '' }) {
    if (!/^\d{4}-\d{2}$/.test(month || '')) throw new Error('Podaj miesiąc w formacie RRRR-MM.');
    const num = this._normalizeCpiValue(cpi_yoy_pct);
    if (!Number.isFinite(num) || num < -50 || num > 200) throw new Error('Podaj poprawną wartość inflacji r/r (% lub indeks GUS np. 103,1).');
    this.db.prepare(`
      INSERT INTO inflation_monthly (month, cpi_yoy_pct, note)
      VALUES (?, ?, ?)
      ON CONFLICT(month) DO UPDATE SET cpi_yoy_pct = excluded.cpi_yoy_pct, note = excluded.note
    `).run(month, num, String(note || '').trim());
  }

  bulkUpsertMonthlyInflation({ startMonth, rawText, note = 'Excel/GUS' }) {
    const lines = String(rawText || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (!lines.length) throw new Error('Wklej co najmniej jedną wartość inflacji.');
    let curYm = /^\d{4}-\d{2}$/.test(startMonth || '') ? startMonth : null;

    const nextYm = (ym) => {
      const [yStr, mStr] = ym.split('-');
      let y = Number(yStr), m = Number(mStr) + 1;
      if (m > 12) { m = 1; y++; }
      return `${y}-${String(m).padStart(2, '0')}`;
    };

    let count = 0;
    this.runInTransaction(() => {
      for (const line of lines) {
        const parts = line.split(/[\t;]+/).map(p => p.trim()).filter(Boolean);
        let month = null;
        let valRaw = null;
        if (parts.length >= 2 && /^\d{4}-\d{2}$/.test(parts[0])) {
          month = parts[0];
          valRaw = parts[1];
        } else {
          if (!curYm) throw new Error('Podaj miesiąc początkowy (RRRR-MM) dla wklejonej serii.');
          month = curYm;
          valRaw = parts[0];
          curYm = nextYm(curYm);
        }
        const num = this._normalizeCpiValue(valRaw);
        if (!Number.isFinite(num)) throw new Error(`Nieprawidłowa wartość w wierszu: "${line}"`);
        this.upsertMonthlyInflation({ month, cpi_yoy_pct: num, note });
        count++;
      }
    });
    return { imported: count };
  }

  deleteMonthlyInflation(month) {
    this.db.prepare('DELETE FROM inflation_monthly WHERE month = ?').run(String(month || ''));
  }

  // --- CSV PROFILES ---
  saveCsvProfile(p) {
    const name = String(p.name || '').trim();
    if (!name) throw new Error('Podaj nazwę profilu banku.');
    this.db.prepare(`
      INSERT INTO csv_profiles (name, separator, encoding, date_col, desc_cols, amount_col, debit_col, credit_col, header_row)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        separator = excluded.separator, encoding = excluded.encoding, date_col = excluded.date_col,
        desc_cols = excluded.desc_cols, amount_col = excluded.amount_col,
        debit_col = excluded.debit_col, credit_col = excluded.credit_col, header_row = excluded.header_row
    `).run(
      name,
      p.separator || ';',
      p.encoding || 'auto',
      Number(p.date_col) || 0,
      String(p.desc_cols ?? '1'),
      p.amount_col !== undefined && p.amount_col !== null && p.amount_col !== '' ? Number(p.amount_col) : -1,
      p.debit_col !== undefined && p.debit_col !== null && p.debit_col !== '' ? Number(p.debit_col) : null,
      p.credit_col !== undefined && p.credit_col !== null && p.credit_col !== '' ? Number(p.credit_col) : null,
      Number(p.header_row) || 0
    );
  }

  deleteCsvProfile(id) {
    this.db.prepare('DELETE FROM csv_profiles WHERE id = ?').run(Number(id));
  }
}

module.exports = {
  BudgetDB,
  formatMonthLabel,
  round2,
  normalizeDesc,
  makeImportHash
};
