'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { exec } = require('node:child_process');

const { BudgetDB } = require('./src/db');
const { previewCsv } = require('./src/csv-parser');
const { generateBudgetXlsx } = require('./src/xlsx-export');
const { previewXlsx, importXlsxData } = require('./src/xlsx-import');
const { fetchFboFeed } = require('./src/fbo-feed');

// --- CLI FLAGS ---
const args = process.argv.slice(2);
const lanMode = args.includes('--lan');
const openBrowser = args.includes('--open');
const portArg = args.find(a => a.startsWith('--port='));
const requestedPort = portArg ? parseInt(portArg.split('=')[1], 10) : 3456;
const dbArg = args.find(a => a.startsWith('--db='));
const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const BACKUP_DIR = path.join(ROOT_DIR, 'backups');
const DB_PATH = dbArg ? path.resolve(dbArg.split('=')[1]) : path.join(DATA_DIR, 'budzet.db');

fs.mkdirSync(BACKUP_DIR, { recursive: true });
const db = new BudgetDB(DB_PATH);

let lastActiveMonth = db.getDefaultMonth();
let lastBackupInfo = null;
let backupTimer = null;

function isCgnatIp(ip) {
  const parts = String(ip || '').split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function getLanCandidates() {
  const ifaces = os.networkInterfaces();
  const virtualRe = /vethernet|wsl|hyper-v|virtualbox|vmware|docker|vbox|loopback|teredo|isatap/i;
  const vpnRe = /tailscale|wireguard|zerotier|vpn/i;
  const list = [];

  for (const name of Object.keys(ifaces)) {
    if (virtualRe.test(name)) continue;
    for (const net of ifaces[name] || []) {
      if (net.family !== 'IPv4' || net.internal) continue;
      if (net.address.startsWith('169.254.')) continue;
      const isVpn = vpnRe.test(name) || isCgnatIp(net.address);
      const isWifi = /wi-?fi|wlan/i.test(name);
      const ipRank = net.address.startsWith('192.168.') ? 1
        : net.address.startsWith('10.') ? 2
        : /^172\.(1[6-9]|2\d|3[01])\./.test(net.address) ? 3
        : 4;
      const score = (isVpn ? 100 : 0) + (isWifi ? 0 : 10) + ipRank;
      list.push({ name, ip: net.address, kind: isVpn ? 'vpn' : 'lan', score });
    }
  }

  return list.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
}

function getLanUrls(port) {
  return getLanCandidates().map(c => ({
    name: c.name,
    ip: c.ip,
    kind: c.kind,
    url: `http://${c.ip}:${port}`
  }));
}

const MAX_DAILY_BACKUPS = 10;

function rotateDailyBackups() {
  try {
    const files = fs.readdirSync(BACKUP_DIR)
      .filter(f => /^Budzet_\d{4}-\d{2}-\d{2}(_\d{4})?\.xlsx$/.test(f))
      .map(f => {
        const full = path.join(BACKUP_DIR, f);
        return { name: f, full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name));
    if (files.length > MAX_DAILY_BACKUPS) {
      files.slice(MAX_DAILY_BACKUPS).forEach(f => {
        try { fs.unlinkSync(f.full); } catch (_) {}
      });
    }
    return Math.min(files.length, MAX_DAILY_BACKUPS);
  } catch (_) {
    return 0;
  }
}

function getBackupCount() {
  try {
    return fs.readdirSync(BACKUP_DIR).filter(f => f.toLowerCase().endsWith('.xlsx')).length;
  } catch (_) {
    return 0;
  }
}

function writeBackupFile(month, isAuto = false) {
  const targetMonth = /^\d{4}-\d{2}$/.test(month || '') ? month : lastActiveMonth;
  const buf = generateBudgetXlsx(db, targetMonth);
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const dayStamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const timeStamp = `${pad(now.getHours())}${pad(now.getMinutes())}`;

  const latestPath = path.join(BACKUP_DIR, 'Budzet_auto_latest.xlsx');
  fs.writeFileSync(latestPath, buf);

  let savedName = 'Budzet_auto_latest.xlsx';
  let savedPath = latestPath;
  const dailyName = `Budzet_${dayStamp}.xlsx`;
  const dailyPath = path.join(BACKUP_DIR, dailyName);

  if (isAuto) {
    // Auto-backup creates 1 daily snapshot if today's copy does not exist yet (never overwrites)
    if (!fs.existsSync(dailyPath)) {
      fs.writeFileSync(dailyPath, buf);
      rotateDailyBackups();
    }
  } else {
    // Manual backup never overwrites an existing file from today: appends _HHMM if needed
    if (!fs.existsSync(dailyPath)) {
      savedName = dailyName;
      savedPath = dailyPath;
    } else {
      let candidate = `Budzet_${dayStamp}_${timeStamp}.xlsx`;
      let candidatePath = path.join(BACKUP_DIR, candidate);
      let idx = 1;
      while (fs.existsSync(candidatePath)) {
        candidate = `Budzet_${dayStamp}_${timeStamp}_${idx++}.xlsx`;
        candidatePath = path.join(BACKUP_DIR, candidate);
      }
      savedName = candidate;
      savedPath = candidatePath;
    }
    fs.writeFileSync(savedPath, buf);
    rotateDailyBackups();
  }

  lastBackupInfo = {
    file: savedName,
    path: savedPath,
    latestPath,
    size: buf.length,
    at: now.toISOString(),
    auto: isAuto,
    backupCount: getBackupCount()
  };
  return { buf, info: lastBackupInfo };
}

function scheduleAutoBackup(month) {
  if (month && /^\d{4}-\d{2}$/.test(month)) lastActiveMonth = month;
  if (backupTimer) clearTimeout(backupTimer);
  backupTimer = setTimeout(() => {
    try { writeBackupFile(lastActiveMonth, true); } catch (err) {
      console.error('Auto-backup error:', err.message);
    }
  }, 2500);
}

// --- HTTP HELPERS ---
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req, limitBytes = 15 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error('Plik lub żądanie przekracza limit 15 MB.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (_) {
        reject(new Error('Nieprawidłowy format danych JSON.'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let filePath = pathname === '/' ? '/index.html' : pathname;
  filePath = path.normalize(filePath).replace(/^(\.\.[/\\])+/, '');
  const absPath = path.join(PUBLIC_DIR, filePath);
  if (!absPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(absPath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(absPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(data);
  });
}

let activePort = requestedPort;
const sessions = new Map();

function getSessionUser(req) {
  const cookieHeader = String(req.headers.cookie || '');
  const m = cookieHeader.match(/(?:^|;\s*)budzet_session=([a-f0-9]+)/i);
  if (!m) return null;
  return sessions.get(m[1]) || null;
}

function isAuthRequired() {
  const pinSetting = db.getMeta('lan_pin_required', '0') === '1';
  return (lanMode || pinSetting) && db.hasAnyPin();
}

async function handleApi(req, res, url) {
  const method = req.method;
  const p = url.pathname;

  try {
    let m;
    // Auth endpoints (always accessible)
    if (method === 'GET' && p === '/api/auth/status') {
      return sendJson(res, 200, {
        authRequired: isAuthRequired(),
        currentUser: getSessionUser(req),
        users: db.getUsers(),
        lanMode
      });
    }
    if (method === 'POST' && p === '/api/auth/login') {
      const body = await readJsonBody(req);
      let user = null;
      if (body.pin !== undefined && String(body.pin).trim() !== '') {
        user = db.verifyPin(body.pin);
        if (!user) return sendJson(res, 401, { error: 'Nieprawidłowy PIN.' });
      } else if (body.userId && !isAuthRequired()) {
        user = db.getUsers().find(u => u.id === Number(body.userId)) || null;
        if (!user) return sendJson(res, 404, { error: 'Nie znaleziono profilu.' });
      } else {
        return sendJson(res, 400, { error: 'Podaj PIN.' });
      }
      const token = crypto.randomBytes(24).toString('hex');
      sessions.set(token, { id: user.id, name: user.name, color: user.color });
      res.setHeader('Set-Cookie', `budzet_session=${token}; HttpOnly; Path=/; SameSite=Lax`);
      return sendJson(res, 200, { ok: true, user });
    }
    if (method === 'POST' && p === '/api/auth/logout') {
      const cookieHeader = String(req.headers.cookie || '');
      const m = cookieHeader.match(/(?:^|;\s*)budzet_session=([a-f0-9]+)/i);
      if (m) sessions.delete(m[1]);
      res.setHeader('Set-Cookie', 'budzet_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
      return sendJson(res, 200, { ok: true });
    }

    const sessionUser = getSessionUser(req);
    if (isAuthRequired() && !sessionUser) {
      return sendJson(res, 401, { error: 'Wymagane logowanie PIN-em.', authRequired: true });
    }

    // Users / Couple profiles
    if (method === 'POST' && p === '/api/users') {
      const body = await readJsonBody(req);
      const user = db.saveUser(body);
      scheduleAutoBackup();
      return sendJson(res, 201, user);
    }
    if ((m = p.match(/^\/api\/users\/(\d+)$/)) && method === 'DELETE') {
      db.deleteUser(m[1]);
      scheduleAutoBackup();
      return sendJson(res, 200, { ok: true });
    }

    // Bootstrap
    if (method === 'GET' && p === '/api/bootstrap') {
      const requestedMonth = url.searchParams.get('month');
      const month = /^\d{4}-\d{2}$/.test(requestedMonth || '') ? requestedMonth : lastActiveMonth;
      const deposit = Number(url.searchParams.get('deposit') || 0);
      const mode = url.searchParams.get('mode') === 'full' ? 'full' : 'buy_only';
      const wrapper = url.searchParams.get('wrapper') || 'all';
      const depositTarget = url.searchParams.get('depositTarget') || 'all';
      const horizon = url.searchParams.get('horizon') || 'all';
      const data = db.getBootstrap(month, deposit, mode, wrapper, depositTarget, horizon);
      data.currentUser = sessionUser;
      lastActiveMonth = data.month;
      const lanUrls = getLanUrls(activePort);
      data.server = {
        lanMode,
        port: activePort,
        localUrl: `http://127.0.0.1:${activePort}`,
        lanUrl: lanUrls.length ? lanUrls[0].url : null,
        lanUrls,
        dbPath: DB_PATH,
        backupDir: BACKUP_DIR,
        backupCount: getBackupCount(),
        maxDailyBackups: MAX_DAILY_BACKUPS,
        localFinanseXlsx: fs.existsSync(path.join(ROOT_DIR, 'Finanse.xlsx')),
        lastBackup: lastBackupInfo
      };
      return sendJson(res, 200, data);
    }

    // Expenses range query
    if (method === 'GET' && p === '/api/expenses') {
      const from = url.searchParams.get('from');
      const to = url.searchParams.get('to');
      const items = db.getExpensesByRange(from, to);
      return sendJson(res, 200, { from, to, expenses: items });
    }

    // Expenses
    if (method === 'POST' && p === '/api/expenses') {
      const body = await readJsonBody(req);
      const item = db.addExpense(body);
      scheduleAutoBackup(item.month);
      return sendJson(res, 201, item);
    }
    if (method === 'POST' && p === '/api/expenses/split') {
      const body = await readJsonBody(req);
      const result = db.saveSplitExpense(body);
      if (result.created[0]) scheduleAutoBackup(result.created[0].month);
      return sendJson(res, 201, result);
    }
    if (method === 'POST' && p === '/api/expenses/apply-fixed') {
      const body = await readJsonBody(req);
      const resObj = db.applyFixedTemplates(body.month || lastActiveMonth);
      scheduleAutoBackup(body.month || lastActiveMonth);
      return sendJson(res, 200, resObj);
    }
    if ((m = p.match(/^\/api\/expenses\/(\d+)$/))) {
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        const item = db.updateExpense(m[1], body);
        scheduleAutoBackup(item.month);
        return sendJson(res, 200, item);
      }
      if (method === 'DELETE') {
        db.deleteExpense(m[1]);
        scheduleAutoBackup();
        return sendJson(res, 200, { ok: true });
      }
    }

    // Incomes
    if (method === 'POST' && p === '/api/incomes') {
      const body = await readJsonBody(req);
      const item = db.addIncome(body);
      scheduleAutoBackup(item.month);
      return sendJson(res, 201, item);
    }
    if ((m = p.match(/^\/api\/incomes\/(\d+)$/)) && method === 'DELETE') {
      db.deleteIncome(m[1]);
      scheduleAutoBackup();
      return sendJson(res, 200, { ok: true });
    }

    // Month settings & end-of-month transfers
    if ((m = p.match(/^\/api\/month-settings\/(\d{4}-\d{2})$/)) && method === 'PUT') {
      const body = await readJsonBody(req);
      const summary = db.updateMonthSettings(m[1], body);
      scheduleAutoBackup(m[1]);
      return sendJson(res, 200, summary);
    }
    if ((m = p.match(/^\/api\/month-settings\/(\d{4}-\d{2})\/execute-transfers$/)) && method === 'POST') {
      const body = await readJsonBody(req);
      const summary = db.executeMonthTransfers(m[1], body.target);
      scheduleAutoBackup(m[1]);
      return sendJson(res, 200, summary);
    }
    if ((m = p.match(/^\/api\/month-settings\/(\d{4}-\d{2})\/fwn-to-cushion$/)) && method === 'POST') {
      const body = await readJsonBody(req);
      const summary = db.transferFwnExcessToCushion(m[1], body.amount);
      scheduleAutoBackup(m[1]);
      return sendJson(res, 200, summary);
    }

    // Budget suggestions & period summary
    if (method === 'GET' && p === '/api/budget-suggestions') {
      const months = Number(url.searchParams.get('months') || 3);
      return sendJson(res, 200, db.getBudgetSuggestions(months));
    }
    if (method === 'GET' && p === '/api/period-summary') {
      const granularity = url.searchParams.get('granularity') || 'months';
      const year = url.searchParams.get('year') || null;
      return sendJson(res, 200, db.getPeriodSummary(granularity, year));
    }

    // Bulk budget plans update with history log
    if (method === 'POST' && p === '/api/budget-plans') {
      const body = await readJsonBody(req);
      const resObj = db.updateBudgetPlansBulk(body);
      scheduleAutoBackup(body.month || lastActiveMonth);
      return sendJson(res, 200, resObj);
    }

    // Categories
    if (method === 'POST' && p === '/api/categories') {
      const body = await readJsonBody(req);
      const cat = db.addCategory(body);
      scheduleAutoBackup();
      return sendJson(res, 201, cat);
    }
    if ((m = p.match(/^\/api\/categories\/(\d+)$/)) && method === 'PUT') {
      const body = await readJsonBody(req);
      db.updateCategory(m[1], body);
      scheduleAutoBackup();
      return sendJson(res, 200, { ok: true });
    }

    // Rules
    if (method === 'POST' && p === '/api/rules') {
      const body = await readJsonBody(req);
      db.addRule(body);
      return sendJson(res, 201, { ok: true, rules: db.getRules() });
    }
    if ((m = p.match(/^\/api\/rules\/(\d+)$/)) && method === 'DELETE') {
      db.deleteRule(m[1]);
      return sendJson(res, 200, { ok: true });
    }

    // Fixed templates
    if (method === 'POST' && p === '/api/fixed-templates') {
      const body = await readJsonBody(req);
      db.addFixedTemplate(body);
      return sendJson(res, 201, { ok: true });
    }
    if ((m = p.match(/^\/api\/fixed-templates\/(\d+)$/)) && method === 'DELETE') {
      db.deleteFixedTemplate(m[1]);
      return sendJson(res, 200, { ok: true });
    }

    // XLSX Import (Finanse.xlsx — Wydatki + legacy Koszty + Przychody + Asset classes)
    if (method === 'POST' && p === '/api/xlsx/preview') {
      const body = await readJsonBody(req);
      let buf;
      if (body.useLocalFile) {
        const localPath = path.join(ROOT_DIR, 'Finanse.xlsx');
        if (!fs.existsSync(localPath)) throw new Error('Nie znaleziono pliku Finanse.xlsx w folderze aplikacji.');
        buf = fs.readFileSync(localPath);
      } else if (body.contentBase64) {
        const clean = String(body.contentBase64).replace(/^data:[^;]+;base64,/, '');
        buf = Buffer.from(clean, 'base64');
      } else {
        throw new Error('Wybierz plik .xlsx.');
      }
      const parsed = previewXlsx(db, buf);
      return sendJson(res, 200, { sheetsFound: parsed.sheetsFound, summary: parsed.summary, samples: parsed.samples });
    }
    if (method === 'POST' && p === '/api/xlsx/import') {
      const body = await readJsonBody(req);
      let buf;
      if (body.useLocalFile) {
        const localPath = path.join(ROOT_DIR, 'Finanse.xlsx');
        if (!fs.existsSync(localPath)) throw new Error('Nie znaleziono pliku Finanse.xlsx w folderze aplikacji.');
        buf = fs.readFileSync(localPath);
      } else if (body.contentBase64) {
        const clean = String(body.contentBase64).replace(/^data:[^;]+;base64,/, '');
        buf = Buffer.from(clean, 'base64');
      } else {
        throw new Error('Wybierz plik .xlsx.');
      }
      const parsed = previewXlsx(db, buf);
      const result = importXlsxData(db, parsed, body.options || {});
      scheduleAutoBackup(result.latestMonth || lastActiveMonth);
      return sendJson(res, 201, { ok: true, result });
    }

    // CSV Import & Profiles
    if (method === 'POST' && p === '/api/csv/preview') {
      const body = await readJsonBody(req);
      const result = previewCsv(db, body);
      return sendJson(res, 200, result);
    }
    if (method === 'POST' && p === '/api/csv/import') {
      const body = await readJsonBody(req);
      const rows = Array.isArray(body.rows) ? body.rows : [];
      let importedExp = 0;
      let importedInc = 0;
      db.runInTransaction(() => {
        for (const r of rows) {
          if (r.kind === 'income') {
            db.addIncome({
              month: r.date.slice(0, 7),
              date: r.date,
              source: r.description,
              amount: r.amount,
              import_hash: r.import_hash || null
            });
            importedInc++;
          } else {
            db.addExpense({
              month: r.date.slice(0, 7),
              date: r.date,
              description: r.description,
              amount: r.amount,
              category_id: r.category_id,
              is_fwn: !!r.is_fwn,
              source: 'csv',
              import_hash: r.import_hash || null
            });
            importedExp++;
          }
        }
      });
      scheduleAutoBackup(rows[0] ? rows[0].date.slice(0, 7) : lastActiveMonth);
      return sendJson(res, 201, { ok: true, importedExpenses: importedExp, importedIncomes: importedInc });
    }
    if (method === 'POST' && p === '/api/csv/profiles') {
      const body = await readJsonBody(req);
      db.saveCsvProfile(body);
      return sendJson(res, 201, { ok: true, profiles: db.getCsvProfiles() });
    }
    if ((m = p.match(/^\/api\/csv\/profiles\/(\d+)$/)) && method === 'DELETE') {
      db.deleteCsvProfile(m[1]);
      return sendJson(res, 200, { ok: true });
    }

    // Manual RSS refresh from marciniwuc.com (zero background traffic)
    if (method === 'POST' && p === '/api/fbo-feed/refresh') {
      try {
        const result = await fetchFboFeed(8);
        const cached = db.saveFboFeedCache(result.items, result.fetchedAt);
        return sendJson(res, 200, { ok: true, ...cached });
      } catch (err) {
        return sendJson(res, 503, {
          error: 'Brak połączenia z internetem lub serwis marciniwuc.com nie odpowiedział. Linki do rankingów nadal działają po włączeniu sieci.'
        });
      }
    }

    // Meta / Invest / Fortress settings
    if (method === 'PUT' && p === '/api/meta-settings') {
      const body = await readJsonBody(req);
      const settings = db.updateMetaSettings(body);
      return sendJson(res, 200, { ok: true, settings });
    }

    // Investment transactions log
    if (method === 'POST' && p === '/api/investments/transactions') {
      const body = await readJsonBody(req);
      const resObj = db.addInvestmentTransaction(body);
      scheduleAutoBackup();
      return sendJson(res, 201, resObj);
    }
    if ((m = p.match(/^\/api\/investments\/transactions\/(\d+)$/)) && method === 'DELETE') {
      db.deleteInvestmentTransaction(m[1]);
      scheduleAutoBackup();
      return sendJson(res, 200, { ok: true });
    }

    // Investments
    if (method === 'POST' && p === '/api/investments/assets') {
      const body = await readJsonBody(req);
      const a = db.addAsset(body);
      scheduleAutoBackup();
      return sendJson(res, 201, a);
    }
    if ((m = p.match(/^\/api\/investments\/assets\/(\d+)$/))) {
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        db.updateAsset(m[1], body);
        scheduleAutoBackup();
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'DELETE') {
        db.deleteAsset(m[1]);
        scheduleAutoBackup();
        return sendJson(res, 200, { ok: true });
      }
    }
    if (method === 'POST' && p === '/api/investments/apply-rebalance') {
      const body = await readJsonBody(req);
      const updated = db.applyRebalance(body.deposit || 0, body.mode || 'buy_only', body.saveSnapshotMonth || null);
      scheduleAutoBackup();
      return sendJson(res, 200, updated);
    }
    if (method === 'POST' && p === '/api/investments/readings') {
      const body = await readJsonBody(req);
      const resObj = db.recordAssetReadings(body);
      scheduleAutoBackup();
      return sendJson(res, 200, resObj);
    }
    if (method === 'POST' && p === '/api/investments/snapshots') {
      const body = await readJsonBody(req);
      db.saveSnapshot(body);
      scheduleAutoBackup();
      return sendJson(res, 201, { ok: true });
    }
    if ((m = p.match(/^\/api\/investments\/snapshots\/(\d+)$/)) && method === 'DELETE') {
      db.deleteSnapshot(m[1]);
      scheduleAutoBackup();
      return sendJson(res, 200, { ok: true });
    }

    // Monthly Inflation (offline CPI readings)
    if (method === 'POST' && p === '/api/inflation') {
      const body = await readJsonBody(req);
      db.upsertMonthlyInflation(body);
      scheduleAutoBackup();
      return sendJson(res, 201, { ok: true });
    }
    if (method === 'POST' && p === '/api/inflation/bulk') {
      const body = await readJsonBody(req);
      const resObj = db.bulkUpsertMonthlyInflation(body);
      scheduleAutoBackup();
      return sendJson(res, 201, resObj);
    }
    if ((m = p.match(/^\/api\/inflation\/(\d{4}-\d{2})$/)) && method === 'DELETE') {
      db.deleteMonthlyInflation(m[1]);
      scheduleAutoBackup();
      return sendJson(res, 200, { ok: true });
    }

    // Accounts
    if (method === 'POST' && p === '/api/accounts') {
      const body = await readJsonBody(req);
      db.addAccount(body);
      scheduleAutoBackup();
      return sendJson(res, 201, { ok: true });
    }
    if ((m = p.match(/^\/api\/accounts\/(\d+)$/))) {
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        db.updateAccount(m[1], body);
        scheduleAutoBackup();
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'DELETE') {
        db.deleteAccount(m[1]);
        scheduleAutoBackup();
        return sendJson(res, 200, { ok: true });
      }
    }

    // Backup XLSX
    if (method === 'POST' && p === '/api/backup/xlsx') {
      const body = await readJsonBody(req);
      const { info } = writeBackupFile(body.month || lastActiveMonth, false);
      return sendJson(res, 200, { ok: true, backup: info });
    }
    if (method === 'GET' && p === '/api/backup/download') {
      const month = url.searchParams.get('month') || lastActiveMonth;
      const { buf, info } = writeBackupFile(month, false);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${info.file}"`,
        'Content-Length': buf.length
      });
      res.end(buf);
      return;
    }

    // Reset demo data
    if (method === 'POST' && p === '/api/reset-demo') {
      db.resetDemoData();
      scheduleAutoBackup();
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: 'Nie znaleziono endpointu API.' });
  } catch (err) {
    return sendJson(res, 400, { error: err.message || 'Błąd przetwarzania żądania.' });
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url);
  } else {
    serveStatic(req, res, url.pathname);
  }
});

const host = lanMode ? '0.0.0.0' : '127.0.0.1';

function startListening(port, attemptsLeft = 10) {
  server.once('error', err => {
    if (err.code === 'EADDRINUSE' && attemptsLeft > 0) {
      startListening(port + 1, attemptsLeft - 1);
    } else {
      console.error('Nie udało się uruchomić serwera:', err.message);
      process.exit(1);
    }
  });
  server.listen(port, host, () => {
    activePort = port;
    const localUrl = `http://127.0.0.1:${port}`;
    console.log('');
    console.log('=====================================================');
    console.log('  BUDŻET DOMOWY — 100% LOKALNIE / OFFLINE');
    console.log('=====================================================');
    console.log(`  Adres na komputerze:  ${localUrl}`);
    if (port !== requestedPort) {
      console.log(`  [UWAGA] Port ${requestedPort} był zajęty (np. otwarte Uruchom_Budzet.bat).`);
      console.log(`          Użyto portu ${port} — zamknij stare okno serwera, aby mieć stały adres.`);
    }
    if (lanMode) {
      const lanUrls = getLanUrls(port);
      if (lanUrls.length) {
        for (const u of lanUrls) {
          const kindLabel = u.kind === 'vpn' ? 'VPN' : 'sieć domowa';
          console.log(`  Telefon (${kindLabel} · ${u.name}): ${u.url}`);
        }
        console.log('  Jeśli telefon nie widzi strony, uruchom raz: Odblokuj_WiFi_Zapora.bat');
      } else {
        console.log('  Tryb LAN włączony (nie wykryto adresu Wi-Fi/Ethernet IPv4)');
      }
    } else {
      console.log('  Tryb bezpieczny: dostęp wyłącznie z tego komputera.');
    }
    console.log(`  Baza danych:          ${DB_PATH}`);
    console.log(`  Folder backupów .xlsx:${BACKUP_DIR}`);
    console.log('  Aby zatrzymać aplikację, zamknij to okno (lub Ctrl+C).');
    console.log('=====================================================');
    console.log('');

    // Ensure initial Excel backup exists
    try { writeBackupFile(lastActiveMonth, true); } catch (_) {}

    if (openBrowser && process.platform === 'win32') {
      exec(`cmd /c start "" "${localUrl}"`, () => {});
    }
  });
}

startListening(requestedPort);

process.on('SIGINT', () => {
  try { db.close(); } catch (_) {}
  server.close(() => process.exit(0));
});
