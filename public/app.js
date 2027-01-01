'use strict';

(function () {
  // --- APP STATE ---
  let data = null;
  let activeTab = 'wydatki';
  let activeMonth = '';
  let expFwnFilter = 'all';
  let expViewMode = 'list';
  let expMergeDupes = true;
  let expandedExpGroups = new Set();
  let expSearch = '';
  let expCatFilter = '';
  let expSort = 'date_desc';
  let expDateFrom = '';
  let expDateTo = '';
  let rangeExpensesCache = null;
  let popoverYear = new Date().getFullYear();
  let invDeposit = 0;
  let invMode = 'buy_only';
  let invWrapperFilter = 'all';
  let invDepositTargets = new Set(['standard', 'ike', 'ikze', 'oki']);
  let invHorizonFilter = 'all';
  let invGroupByName = false;
  let invChartRange = 'all';
  let expandedAssetGroups = new Set();
  let assetModalWrapper = 'standard';
  let assetModalColor = '#1e3a5f';
  let editingAssetId = null;
  let txModalType = 'buy';
  let periodGranularity = 'months';
  let sugMonths = 3;
  let showAllHistory = false;
  let showAllInvTx = false;
  let lastSuggestions = null;
  const SHORT_MONTHS_PL = ['Sty', 'Lut', 'Mar', 'Kwi', 'Maj', 'Cze', 'Lip', 'Sie', 'Wrz', 'Paź', 'Lis', 'Gru'];
  const FULL_MONTHS_PL = ['Styczeń', 'Luty', 'Marzec', 'Kwiecień', 'Maj', 'Czerwiec', 'Lipiec', 'Sierpień', 'Wrzesień', 'Październik', 'Listopad', 'Grudzień'];
  let splitContext = { replaceExpenseId: null, existingGroupId: null, csvRowIdx: null, parts: [] };
  let csvState = { contentBase64: null, rawText: null, preview: null, rows: [] };
  let xlsxState = { useLocalFile: false, contentBase64: null, preview: null };
  let lastAmountInput = null;

  const {
    evaluateMathExpr,
    flashSaved,
    $,
    fmtPln,
    fmtPct,
    parseNum,
    esc,
    hexRgba,
    pillHtml,
    currentCalendarMonth,
    shiftMonthKey,
    wrapperLabel,
    syncSegmented,
    bindSegmented,
    computeRebalanceTrades,
    defaultDateForMonth
  } = window.BudzetUtils;

  function toast(msg, type = 'ok', undoFn = null) {
    const wrap = $('toastWrap');
    const el = document.createElement('div');
    el.className = 'toast' + (type === 'warn' ? ' warn' : type === 'err' ? ' err' : '');
    const textSpan = document.createElement('span');
    textSpan.textContent = msg;
    el.appendChild(textSpan);
    if (typeof undoFn === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-undo';
      btn.textContent = 'Cofnij';
      btn.addEventListener('click', async () => {
        el.remove();
        try { await undoFn(); } catch (err) { toast(err.message, 'err'); }
      });
      el.appendChild(btn);
    }
    wrap.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.2s ease';
      setTimeout(() => el.remove(), 220);
    }, undoFn ? 7000 : 3400);
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...opts,
      body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body
    });
    const json = await res.json().catch(() => ({}));
    if (res.status === 401 && json.authRequired) {
      openPinModal(true);
      throw new Error(json.error || 'Wymagane logowanie PIN-em.');
    }
    if (!res.ok) throw new Error(json.error || `Błąd serwera (${res.status})`);
    return json;
  }

  function openPinModal(locked = false) {
    const modal = $('pinLockModal');
    if (!modal) return;
    $('pinLockCloseBtn').classList.toggle('hidden', locked);
    $('pinLockSub').textContent = locked
      ? 'Dostęp chroniony PIN-em. Podaj PIN swojego profilu.'
      : 'Podaj PIN lub wybierz profil poniżej.';
    $('pinLockInput').value = '';
    modal.classList.remove('hidden');
    setTimeout(() => $('pinLockInput').focus(), 50);

    const qp = $('pinQuickProfiles');
    if (qp && data && Array.isArray(data.users) && !locked) {
      qp.innerHTML = data.users.map(u =>
        `<button type="button" class="btn btn-sm quick-switch-user" data-id="${u.id}" data-has-pin="${u.hasPin ? '1' : '0'}">${pillHtml(u.name, u.color)}</button>`
      ).join('');
      qp.querySelectorAll('.quick-switch-user').forEach(btn => {
        btn.addEventListener('click', async () => {
          if (btn.dataset.hasPin === '1') {
            $('pinLockInput').focus();
            return toast('Ten profil ma PIN — wpisz go powyżej.');
          }
          await api('/api/auth/login', { method: 'POST', body: { userId: Number(btn.dataset.id) } });
          modal.classList.add('hidden');
          await reload();
        });
      });
    } else if (qp) {
      qp.innerHTML = '';
    }
  }

  function buildCatOptions(selectedId = '', includeEmptyLabel = null) {
    const monthly = data.categories.filter(c => c.group_type === 'monthly');
    const fwn = data.categories.filter(c => c.group_type === 'fwn');
    const opt = c => `<option value="${c.id}" ${String(c.id) === String(selectedId) ? 'selected' : ''}>${esc(c.name)}${c.group_type === 'fwn' ? ' (FWN)' : ''}</option>`;
    return (includeEmptyLabel ? `<option value="">${esc(includeEmptyLabel)}</option>` : '') +
      `<optgroup label="Budżet miesięczny">${monthly.map(opt).join('')}</optgroup>` +
      `<optgroup label="FWN — nieregularne (auto-FWN)">${fwn.map(opt).join('')}</optgroup>`;
  }

  function catById(id) {
    return data.categories.find(c => Number(c.id) === Number(id));
  }

  function matchLocalRule(text) {
    const lower = String(text || '').toLowerCase();
    for (const r of data.rules) {
      if (lower.includes(r.keyword.toLowerCase())) return r;
    }
    return null;
  }

  function fmtDatePl(iso) {
    if (!iso) return '';
    const m = String(iso).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return String(iso);
    return `${m[3]}/${m[2]}/${m[1]}`;
  }

  function parseDatePl(str) {
    if (!str) return null;
    const s = String(str).trim();
    if (!s) return null;
    let y, m, d;
    let match = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
    if (match) {
      d = Number(match[1]);
      m = Number(match[2]);
      y = Number(match[3]);
    } else if ((match = s.match(/^(\d{4})-(\d{2})-(\d{2})$/))) {
      y = Number(match[1]);
      m = Number(match[2]);
      d = Number(match[3]);
    } else {
      return null;
    }
    if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }

  function setDatePlInput(idOrEl, iso) {
    const el = typeof idOrEl === 'string' ? $(idOrEl) : idOrEl;
    if (!el) return;
    el.value = iso ? fmtDatePl(iso) : '';
    const wrap = el.closest('.date-pl-wrap');
    const native = wrap ? wrap.querySelector('.date-pl-native') : null;
    if (native) native.value = (iso && /^\d{4}-\d{2}-\d{2}/.test(iso)) ? iso.slice(0, 10) : '';
  }

  function getDatePlInput(idOrEl) {
    const el = typeof idOrEl === 'string' ? $(idOrEl) : idOrEl;
    if (!el) return null;
    return parseDatePl(el.value);
  }

  function initDatePlWrappers(root = document) {
    root.querySelectorAll('.date-pl-wrap').forEach(wrap => {
      if (wrap.dataset.plInit === '1') return;
      wrap.dataset.plInit = '1';
      const txt = wrap.querySelector('.date-pl-input');
      const btn = wrap.querySelector('.date-pl-cal-btn');
      const native = wrap.querySelector('.date-pl-native');
      if (!txt || !native) return;

      if (btn) {
        btn.addEventListener('click', () => {
          const iso = parseDatePl(txt.value);
          if (iso) native.value = iso;
          try {
            if (typeof native.showPicker === 'function') native.showPicker();
            else { native.focus(); native.click(); }
          } catch (_) {
            native.focus();
            native.click();
          }
        });
      }

      native.addEventListener('change', () => {
        if (!native.value) return;
        txt.value = fmtDatePl(native.value);
        txt.dispatchEvent(new Event('change', { bubbles: true }));
      });

      txt.addEventListener('blur', () => {
        const raw = txt.value.trim();
        if (!raw) return;
        const iso = parseDatePl(raw);
        if (iso) {
          txt.value = fmtDatePl(iso);
          native.value = iso;
        }
      });
    });
  }

  // --- LOAD DATA ---
  async function reload() {
    const depTargetParam = invDepositTargets.size === 4 ? 'all' : Array.from(invDepositTargets).join(',');
    const params = new URLSearchParams({
      deposit: String(invDeposit),
      mode: invMode,
      wrapper: invWrapperFilter,
      depositTarget: depTargetParam,
      horizon: invHorizonFilter
    });
    if (activeMonth) params.set('month', activeMonth);
    data = await api(`/api/bootstrap?${params.toString()}`);
    activeMonth = data.month;
    renderAll();
  }

  // --- RENDER HEADER & STICKY GLOBAL PERIOD BAR ---
  function renderHeader() {
    $('badgeExpenses').textContent = data.expenses.length;
    $('badgeIncomes').textContent = data.incomes.length;

    const lb = data.server.lastBackup;
    if (lb) {
      const dt = new Date(lb.at);
      const t = dt.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
      $('backupStatusText').textContent = `Baza SQLite · 1 auto-backup + maks. ${data.server.maxDailyBackups || 10} kopii dziennych (${data.server.backupCount || 1}) · ost.: ${t}`;
    }

    renderGlobalPeriodBar();

    $('demoBanner').classList.toggle('hidden', !data.isDemo);

    const profBtn = $('activeProfileBtn');
    if (profBtn) {
      const users = data.users || [];
      profBtn.classList.toggle('hidden', users.length === 0);
      if (users.length > 0) {
        const cur = data.currentUser || users[0];
        profBtn.innerHTML = pillHtml(cur.name, cur.color);
      }
    }

    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === activeTab);
    });
    document.querySelectorAll('.tab-panel').forEach(panel => {
      panel.classList.toggle('hidden', panel.id !== `tab-${activeTab}`);
    });
  }

  function renderMonthPopover() {
    const [curYearStr] = activeMonth.split('-');
    const curYear = Number(curYearStr);
    const todayYm = currentCalendarMonth();
    const activity = data.monthActivity || {};
    const years = Array.from(new Set([...(data.years || []), curYear, popoverYear])).sort((a, b) => b - a);

    $('mpYearLabel').textContent = popoverYear;
    $('mpYearPills').innerHTML = years.map(y =>
      `<button type="button" class="year-btn ${y === popoverYear ? 'active' : ''}" data-year="${y}">${y}</button>`
    ).join('');
    $('mpYearPills').querySelectorAll('.year-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        popoverYear = Number(btn.dataset.year);
        renderMonthPopover();
      });
    });

    $('mpMonthGrid').innerHTML = SHORT_MONTHS_PL.map((label, idx) => {
      const mm = String(idx + 1).padStart(2, '0');
      const ym = `${popoverYear}-${mm}`;
      const act = activity[ym];
      const hasData = !!(act && (act.expenses > 0 || act.incomes > 0));
      const isToday = ym === todayYm;
      return `<button type="button" class="month-chip ${ym === activeMonth ? 'active' : ''} ${hasData ? 'has-data' : ''} ${isToday ? 'is-today' : ''}" data-ym="${ym}" title="${FULL_MONTHS_PL[idx]} ${popoverYear}${act ? ` (${act.expenses} wyd., ${act.incomes} przych.)` : ''}">${label}</button>`;
    }).join('');
    $('mpMonthGrid').querySelectorAll('.month-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        activeMonth = btn.dataset.ym;
        expDateFrom = ''; expDateTo = '';
        setDatePlInput('expDateFrom', '');
        setDatePlInput('expDateTo', '');
        rangeExpensesCache = null;
        closeMonthPopover();
        reload();
      });
    });
  }

  function closeMonthPopover() {
    const pop = $('monthPopover');
    const trig = $('periodTriggerBtn');
    if (pop) pop.classList.add('hidden');
    if (trig) trig.setAttribute('aria-expanded', 'false');
  }

  function renderGlobalPeriodBar() {
    const [curYearStr, curMonthStr] = activeMonth.split('-');
    const curYear = Number(curYearStr);
    const curMonthNum = Number(curMonthStr);
    $('activePeriodTitle').textContent = `${FULL_MONTHS_PL[curMonthNum - 1] || curMonthStr} ${curYear}`;
    popoverYear = curYear;

    const todayBtn = $('periodTodayBtn');
    if (todayBtn) todayBtn.disabled = activeMonth === currentCalendarMonth();

    const f = data.freshness || {};
    const fEl = $('freshnessInline');
    fEl.classList.remove('stale');
    if (!f.lastExpense) {
      fEl.textContent = 'Brak wpisów w bazie';
    } else {
      const days = f.daysSinceLastExpense;
      const datePl = fmtDatePl(f.lastExpense.date);
      if (days !== null && days > 7) {
        fEl.classList.add('stale');
        fEl.textContent = `Ostatni wpis: ${datePl} (${days} dni temu — pora zaktualizować)`;
      } else {
        fEl.textContent = `Ostatni wpis: ${datePl} · ${f.lastExpense.description}`;
      }
    }

    renderMonthPopover();
  }

  function groupDuplicateExpenses(items) {
    const map = new Map();
    const order = [];
    for (const e of items) {
      const normName = String(e.description || '').trim().toLowerCase().replace(/\s+/g, ' ');
      const key = `${e.month}|${normName}|${e.category_id}|${e.is_fwn ? 1 : 0}`;
      if (!map.has(key)) {
        map.set(key, {
          key,
          items: [],
          total: 0,
          latestDate: e.date,
          earliestDate: e.date,
          representative: e
        });
        order.push(key);
      }
      const g = map.get(key);
      g.items.push(e);
      g.total = Math.round((g.total + Number(e.amount || 0)) * 100) / 100;
      if (e.date > g.latestDate) g.latestDate = e.date;
      if (e.date < g.earliestDate) g.earliestDate = e.date;
    }
    return order.map(k => map.get(k));
  }

  function renderSingleExpenseRowHtml(e, isSubRow = false, catAlert = null) {
    return `
      <tr class="${isSubRow ? 'exp-sub-row' : ''}" style="${alertRowStyle(catAlert)}">
        <td style="white-space:nowrap;">
          <input type="text" class="exp-date-edit" inputmode="numeric" maxlength="10" placeholder="dd/mm/rrrr" data-id="${e.id}" value="${esc(fmtDatePl(e.date))}" title="Kliknij, aby zmienić datę wydatku (dd/mm/rrrr)" />
        </td>
        <td>
          <div class="row-flex" style="flex-wrap:nowrap;gap:4px;">
            <input type="text" class="exp-desc-edit" data-id="${e.id}" value="${esc(e.description)}" title="Kliknij, aby edytować opis" />
            ${e.split_group_id ? '<span class="tag tag-split" title="Część podzielonego paragonu">Podzielony</span>' : ''}
          </div>
        </td>
        <td><div class="row-flex" style="gap:5px;flex-wrap:wrap;">${pillHtml(e.category_name, e.category_color)}${isSubRow ? '' : alertBadgeHtml(catAlert)}</div></td>
        <td class="center">${e.is_fwn ? '<span class="tag tag-fwn">FWN</span>' : '<span class="muted">Bieżący</span>'}</td>
        <td class="num">
          <input type="text" inputmode="text" class="exp-amount-edit" data-id="${e.id}" value="${Number(e.amount).toFixed(2).replace('.', ',')}" title="Kliknij, aby zmienić kwotę (obsługuje np. 25+15)" />
        </td>
        <td class="num" style="white-space:nowrap;">
          <button type="button" class="btn btn-sm split-row-btn" data-id="${e.id}" title="Rozbij ten paragon na kilka kategorii">Rozbij</button>
          <button type="button" class="btn btn-danger-ghost del-exp-btn" data-id="${e.id}" title="Usuń">×</button>
        </td>
      </tr>
    `;
  }

  // --- RENDER TAB 1: WYDATKI ---
  function getCategoryAlertMap() {
    const map = new Map();
    for (const a of (data.anomalies || [])) {
      const peak = Math.max(a.diffPct || 0, a.yoyPct || 0);
      const level = peak >= 50 ? 'high' : 'warn';
      const label = a.diffPct !== null && a.diffPct >= 25
        ? `+${a.diffPct.toFixed(0)}% vs 6m`
        : `+${a.yoyPct.toFixed(0)}% r/r`;
      map.set(Number(a.category_id), { level, label, title: `Przekroczenie progu: ${label}` });
    }
    const cats = (data.summary && data.summary.categories) || [];
    for (const c of cats) {
      if (c.group_type === 'monthly' && c.monthly_plan > 0 && c.spent > c.monthly_plan && !map.has(Number(c.id))) {
        const overPct = Math.round(((c.spent - c.monthly_plan) / c.monthly_plan) * 100);
        map.set(Number(c.id), {
          level: overPct >= 25 ? 'high' : 'warn',
          label: `+${overPct}% ponad plan`,
          title: `Przekroczony plan kategorii (${fmtPln(c.spent)} / ${fmtPln(c.monthly_plan)})`
        });
      }
    }
    return map;
  }

  function alertRowStyle(alert) {
    if (!alert) return '';
    return alert.level === 'high'
      ? 'background:rgba(239,68,68,0.06);box-shadow:inset 3px 0 0 rgba(239,68,68,0.55);'
      : 'background:rgba(245,158,11,0.06);box-shadow:inset 3px 0 0 rgba(245,158,11,0.55);';
  }

  function alertBadgeHtml(alert) {
    if (!alert) return '';
    const cls = alert.level === 'high' ? 'tag-bad' : 'tag-fwn';
    return `<span class="tag ${cls}" style="font-size:10.5px;padding:1px 6px;" title="${esc(alert.title)}">⚠ ${esc(alert.label)}</span>`;
  }

  function renderAnomaliesBanner() {
    const box = $('budgetAnomaliesBanner');
    if (!box) return;
    const list = data.anomalies || [];
    box.classList.toggle('hidden', list.length === 0);
    if (!list.length) return;
    box.innerHTML = `
      <div class="row-flex" style="gap:8px;flex-wrap:wrap;align-items:center;">
        <strong>⚠ Alerty wydatków:</strong>
        ${list.map(a => {
          const parts = [];
          if (a.diffPct !== null && a.diffPct >= 25) parts.push(`+${a.diffPct.toFixed(0)}% vs śr. 6 mies. (${fmtPln(a.avg6)})`);
          if (a.yoyPct !== null && a.yoyPct >= 30) parts.push(`+${a.yoyPct.toFixed(0)}% r/r`);
          const peak = Math.max(a.diffPct || 0, a.yoyPct || 0);
          const tagCls = peak >= 50 ? 'tag-bad' : 'tag-fwn';
          return `<span class="tag ${tagCls}" title="Wydano ${fmtPln(a.spent)}">${esc(a.category_name)}: ${parts.join(' · ')}</span>`;
        }).join('')}
      </div>
    `;
  }

  function renderCoupleUI() {
    const users = data.users || [];
    const showCouple = !!(data.coupleMode || users.length >= 2);
    const qaRow = $('qaCoupleRow');
    if (qaRow) {
      qaRow.classList.toggle('hidden', !showCouple || users.length === 0);
      if (showCouple && users.length > 0) {
        const prev = $('qaOwner').value;
        const defId = (data.currentUser && data.currentUser.id) || (users[0] && users[0].id);
        $('qaOwner').innerHTML = users.map(u => `<option value="${u.id}">${esc(u.name)}</option>`).join('');
        $('qaOwner').value = prev && users.some(u => String(u.id) === String(prev)) ? prev : String(defId);
      }
    }
    const card = $('coupleSettlementCard');
    if (card) {
      const cs = data.coupleSettlement;
      card.classList.toggle('hidden', !showCouple || !cs);
      if (showCouple && cs) {
        const [u1, u2] = cs.users;
        card.innerHTML = `
          <div class="row-flex" style="justify-content:space-between;flex-wrap:wrap;gap:10px;">
            <div>
              <strong>Rozliczenie pary (${esc(data.summary.label)})</strong>
              <span class="muted" style="font-size:12px;margin-left:8px;">Wspólne: ${fmtPln(cs.sharedTotal)}</span>
            </div>
            <div class="row-flex" style="gap:10px;flex-wrap:wrap;font-size:12.5px;">
              <span>${pillHtml(u1.name, u1.color)} wsp.: <strong>${fmtPln(u1.paidShared)}</strong> (pryw.: ${fmtPln(u1.paidPrivate)})</span>
              <span>${pillHtml(u2.name, u2.color)} wsp.: <strong>${fmtPln(u2.paidShared)}</strong> (pryw.: ${fmtPln(u2.paidPrivate)})</span>
            </div>
            <div class="row-flex" style="gap:8px;flex-wrap:wrap;">
              <span class="tag tag-ok">50/50: ${esc(cs.split5050.text)}${cs.split5050.amount > 0 ? ` (${fmtPln(cs.split5050.amount)})` : ''}</span>
              <span class="tag tag-muted" title="Udział przychodów: ${cs.ratio1Pct}% / ${(100 - cs.ratio1Pct).toFixed(1)}%">Proporcjonalnie: ${esc(cs.splitProportional.text)}${cs.splitProportional.amount > 0 ? ` (${fmtPln(cs.splitProportional.amount)})` : ''}</span>
            </div>
          </div>
        `;
      }
    }
  }

  function renderWydatki() {
    renderCoupleUI();
    renderAnomaliesBanner();
    const s = data.summary;
    const qaIso = getDatePlInput('qaDate');
    if (!qaIso || !qaIso.startsWith(activeMonth)) {
      setDatePlInput('qaDate', defaultDateForMonth(activeMonth));
    }

    const prevCatVal = $('qaCategory').value;
    $('qaCategory').innerHTML = buildCatOptions(prevCatVal || (data.categories.find(c => c.name === 'JEDZENIE')?.id || ''));
    $('expCatFilter').innerHTML = buildCatOptions(expCatFilter, 'Wszystkie kategorie');

    const grandTotal = s.regularWithInv + s.fwnActualSpent;
    const regPct = grandTotal > 0 ? Math.round((s.regularWithInv / grandTotal) * 100) : 0;
    const fwnPct = grandTotal > 0 ? Math.max(0, 100 - regPct) : 0;
    $('expGrandMonthTag').textContent = s.label;
    $('expKpiGrandTotal').textContent = fmtPln(grandTotal);
    $('expGrandRegular').textContent = fmtPln(s.regularWithInv);
    $('expGrandFwn').textContent = fmtPln(s.fwnActualSpent);
    $('expGrandCount').textContent = data.expenses.length;
    $('expGrandBar').innerHTML = grandTotal > 0
      ? `<div style="width:${regPct}%;background:var(--chart-1);" title="Bieżące: ${fmtPln(s.regularWithInv)} (${regPct}%)"></div>
         <div style="width:${fwnPct}%;background:var(--chart-3);" title="FWN: ${fmtPln(s.fwnActualSpent)} (${fwnPct}%)"></div>`
      : '';

    $('expKpiRegular').textContent = fmtPln(s.regularWithInv);
    $('expKpiRegularSub').textContent = `z planu ${fmtPln(s.planWithoutFwn)}`;
    $('expKpiFwn').textContent = fmtPln(s.fwnActualSpent);

    const left = s.planWithoutFwn - s.regularWithInv;
    $('expKpiLeft').textContent = fmtPln(left);
    $('expKpiLeft').style.color = left < 0 ? 'var(--danger)' : 'var(--success)';
    $('expKpiLeftSub').textContent = left < 0 ? 'przekroczony plan bieżący' : 'do wykorzystania';

    $('expKpiCount').textContent = data.expenses.length;
    $('expKpiCountSub').textContent = `razem ${fmtPln(grandTotal)}`;

    document.querySelectorAll('#expFwnSeg button').forEach(b => b.classList.toggle('active', b.dataset.val === expFwnFilter));
    document.querySelectorAll('#expViewSeg button').forEach(b => b.classList.toggle('active', b.dataset.val === expViewMode));
    const mergeCb = $('expMergeDupesCheck');
    if (mergeCb) mergeCb.checked = expMergeDupes;

    const hasRange = !!(expDateFrom || expDateTo);
    $('expClearRangeBtn').classList.toggle('hidden', !hasRange);
    const sourceExpenses = hasRange && rangeExpensesCache ? rangeExpensesCache : data.expenses;

    const q = expSearch.trim().toLowerCase();
    const filtered = sourceExpenses.filter(e => {
      if (expFwnFilter === 'regular' && e.is_fwn) return false;
      if (expFwnFilter === 'fwn' && !e.is_fwn) return false;
      if (expCatFilter && String(e.category_id) !== String(expCatFilter)) return false;
      if (q && !e.description.toLowerCase().includes(q) && !e.category_name.toLowerCase().includes(q)) return false;
      return true;
    });

    const fSum = filtered.reduce((acc, e) => acc + e.amount, 0);
    const fFwnSum = filtered.filter(e => e.is_fwn).reduce((acc, e) => acc + e.amount, 0);
    const rangeLabel = hasRange ? `${expDateFrom ? fmtDatePl(expDateFrom) : 'początek'} → ${expDateTo ? fmtDatePl(expDateTo) : 'dziś'}` : s.label;
    $('expPeriodSummary').innerHTML = `Okres: <strong>${esc(rangeLabel)}</strong> · ${filtered.length} wpisów · Suma: <strong>${fmtPln(fSum)}</strong> (FWN: ${fmtPln(fFwnSum)})`;

    const isEmpty = filtered.length === 0;
    $('expEmpty').classList.toggle('hidden', !isEmpty);
    $('expListContainer').classList.toggle('hidden', isEmpty || expViewMode !== 'list');
    $('expGroupedContainer').classList.toggle('hidden', isEmpty || expViewMode !== 'grouped');

    if (isEmpty) return;

    if ($('expSortSelect')) $('expSortSelect').value = expSort;
    const alertMap = getCategoryAlertMap();

    if (expViewMode === 'list') {
      const groups = expMergeDupes
        ? groupDuplicateExpenses(filtered)
        : filtered.map(e => ({ key: `single_${e.id}`, items: [e], total: e.amount, latestDate: e.date, earliestDate: e.date, representative: e }));

      if (expSort === 'amount_desc') {
        groups.sort((a, b) => b.total - a.total || String(b.latestDate).localeCompare(String(a.latestDate)));
      } else if (expSort === 'amount_asc') {
        groups.sort((a, b) => a.total - b.total || String(b.latestDate).localeCompare(String(a.latestDate)));
      }

      $('expTableBody').innerHTML = groups.map(g => {
        const rep = g.representative;
        const catAlert = alertMap.get(Number(rep.category_id));
        if (g.items.length === 1) {
          return renderSingleExpenseRowHtml(g.items[0], false, catAlert);
        }
        const isOpen = expandedExpGroups.has(g.key);
        const dateRange = g.earliestDate === g.latestDate
          ? fmtDatePl(g.latestDate)
          : `${fmtDatePl(g.earliestDate).slice(0, 5)} – ${fmtDatePl(g.latestDate)}`;
        const sumRow = `
          <tr class="exp-sum-row" style="${alertRowStyle(catAlert)}">
            <td class="muted" style="white-space:nowrap;font-variant-numeric:tabular-nums;">${esc(dateRange)}</td>
            <td>
              <div class="row-flex" style="flex-wrap:wrap;gap:6px;">
                <span>${esc(rep.description)}</span>
                <button type="button" class="tag-sum exp-toggle-group" data-gkey="${esc(g.key)}" title="Kliknij, aby ${isOpen ? 'zwinąć' : 'rozwinąć'} poszczególne wpisy">${g.items.length}× ${isOpen ? '▴' : '▾'}</button>
              </div>
            </td>
            <td><div class="row-flex" style="gap:5px;flex-wrap:wrap;">${pillHtml(rep.category_name, rep.category_color)}${alertBadgeHtml(catAlert)}</div></td>
            <td class="center">${rep.is_fwn ? '<span class="tag tag-fwn">FWN</span>' : '<span class="muted">Bieżący</span>'}</td>
            <td class="num font-bold">${fmtPln(g.total)}</td>
            <td class="num" style="white-space:nowrap;">
              <button type="button" class="btn btn-sm exp-toggle-group" data-gkey="${esc(g.key)}">${isOpen ? 'Zwiń' : 'Rozwiń'}</button>
            </td>
          </tr>
        `;
        const subRows = isOpen ? g.items.map(item => renderSingleExpenseRowHtml(item, true, catAlert)).join('') : '';
        return sumRow + subRows;
      }).join('');
    } else {
      const groups = {};
      filtered.forEach(e => {
        const key = `${e.category_name}|${e.is_fwn ? 1 : 0}`;
        if (!groups[key]) {
          groups[key] = { category_id: e.category_id, name: e.category_name, color: e.category_color, is_fwn: !!e.is_fwn, total: 0, items: [] };
        }
        groups[key].total += e.amount;
        groups[key].items.push(e);
      });
      const sorted = Object.values(groups).sort((a, b) => expSort === 'amount_asc' ? a.total - b.total : b.total - a.total);
      $('expGroupedContainer').innerHTML = sorted.map((g, idx) => {
        const catAlert = alertMap.get(Number(g.category_id));
        const dupGroups = expMergeDupes
          ? groupDuplicateExpenses(g.items)
          : g.items.map(e => ({ key: `single_${e.id}`, items: [e], total: e.amount, latestDate: e.date, earliestDate: e.date, representative: e }));

        if (expSort === 'amount_desc') {
          dupGroups.sort((a, b) => b.total - a.total || String(b.latestDate).localeCompare(String(a.latestDate)));
        } else if (expSort === 'amount_asc') {
          dupGroups.sort((a, b) => a.total - b.total || String(b.latestDate).localeCompare(String(a.latestDate)));
        }

        const rowsHtml = dupGroups.map(dg => {
          if (dg.items.length === 1) {
            const e = dg.items[0];
            return `
              <tr>
                <td style="width:128px;"><input type="text" class="exp-date-edit" inputmode="numeric" maxlength="10" placeholder="dd/mm/rrrr" data-id="${e.id}" value="${esc(fmtDatePl(e.date))}" /></td>
                <td><input type="text" class="exp-desc-edit" data-id="${e.id}" value="${esc(e.description)}" /></td>
                <td class="num" style="width:120px;"><input type="text" inputmode="text" class="exp-amount-edit" data-id="${e.id}" value="${Number(e.amount).toFixed(2).replace('.', ',')}" /></td>
                <td class="num" style="width:110px;">
                  <button type="button" class="btn btn-sm split-row-btn" data-id="${e.id}">Rozbij</button>
                  <button type="button" class="btn btn-danger-ghost del-exp-btn" data-id="${e.id}">×</button>
                </td>
              </tr>
            `;
          }
          const rep = dg.representative;
          const isOpen = expandedExpGroups.has(dg.key);
          const dateRange = dg.earliestDate === dg.latestDate
            ? fmtDatePl(dg.latestDate)
            : `${fmtDatePl(dg.earliestDate).slice(0, 5)} – ${fmtDatePl(dg.latestDate)}`;
          const sumRow = `
            <tr class="exp-sum-row">
              <td class="muted" style="width:128px;font-variant-numeric:tabular-nums;">${esc(dateRange)}</td>
              <td>
                <div class="row-flex" style="gap:6px;">
                  <span>${esc(rep.description)}</span>
                  <button type="button" class="tag-sum exp-toggle-group" data-gkey="${esc(dg.key)}">${dg.items.length}× ${isOpen ? '▴' : '▾'}</button>
                </div>
              </td>
              <td class="num font-bold" style="width:120px;">${fmtPln(dg.total)}</td>
              <td class="num" style="width:110px;"><button type="button" class="btn btn-sm exp-toggle-group" data-gkey="${esc(dg.key)}">${isOpen ? 'Zwiń' : 'Rozwiń'}</button></td>
            </tr>
          `;
          const subRows = isOpen ? dg.items.map(e => `
            <tr class="exp-sub-row">
              <td style="width:128px;"><input type="text" class="exp-date-edit" inputmode="numeric" maxlength="10" placeholder="dd/mm/rrrr" data-id="${e.id}" value="${esc(fmtDatePl(e.date))}" /></td>
              <td><input type="text" class="exp-desc-edit" data-id="${e.id}" value="${esc(e.description)}" /></td>
              <td class="num" style="width:120px;"><input type="text" inputmode="text" class="exp-amount-edit" data-id="${e.id}" value="${Number(e.amount).toFixed(2).replace('.', ',')}" /></td>
              <td class="num" style="width:110px;">
                <button type="button" class="btn btn-sm split-row-btn" data-id="${e.id}">Rozbij</button>
                <button type="button" class="btn btn-danger-ghost del-exp-btn" data-id="${e.id}">×</button>
              </td>
            </tr>
          `).join('') : '';
          return sumRow + subRows;
        }).join('');

        return `
          <details class="cat-group" ${idx < 3 ? 'open' : ''} style="${alertRowStyle(catAlert)}">
            <summary>
              <div class="row-flex">
                ${pillHtml(g.name, g.color)}
                ${g.is_fwn ? '<span class="tag tag-fwn">FWN</span>' : ''}
                ${alertBadgeHtml(catAlert)}
                <span class="muted" style="font-weight:500;font-size:12px;">(${g.items.length} ${g.items.length === 1 ? 'wpis' : 'wpisów'})</span>
              </div>
              <span class="num font-bold">${fmtPln(g.total)}</span>
            </summary>
            <div class="table-wrap">
              <table>
                <tbody>${rowsHtml}</tbody>
              </table>
            </div>
          </details>
        `;
      }).join('');
    }

    document.querySelectorAll('.exp-toggle-group').forEach(btn => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.gkey;
        if (expandedExpGroups.has(key)) expandedExpGroups.delete(key);
        else expandedExpGroups.add(key);
        renderWydatki();
      });
    });

    document.querySelectorAll('.exp-amount-edit').forEach(inp => {
      inp.addEventListener('change', async () => {
        const res = evaluateMathExpr(inp.value);
        if (res.error || res.value <= 0) return toast('Podaj poprawną kwotę lub wyrażenie (np. 25+15).', 'err');
        try {
          await api(`/api/expenses/${inp.dataset.id}`, { method: 'PUT', body: { amount: res.value } });
          flashSaved(inp);
          toast(`Zaktualizowano kwotę: ${fmtPln(res.value)}.`);
          if (expDateFrom || expDateTo) await loadRangeExpenses();
          await reload();
        } catch (err) { toast(err.message, 'err'); }
      });
    });

    document.querySelectorAll('.exp-desc-edit').forEach(inp => {
      inp.addEventListener('change', async () => {
        const val = inp.value.trim();
        if (!val) return toast('Opis nie może być pusty.', 'err');
        try {
          await api(`/api/expenses/${inp.dataset.id}`, { method: 'PUT', body: { description: val } });
          flashSaved(inp);
          await reload();
        } catch (err) { toast(err.message, 'err'); }
      });
    });

    document.querySelectorAll('.exp-date-edit').forEach(inp => {
      inp.addEventListener('change', async () => {
        const iso = parseDatePl(inp.value);
        if (!iso) return toast('Wpisz poprawną datę w formacie dd/mm/rrrr (np. 20/12/2026).', 'err');
        try {
          await api(`/api/expenses/${inp.dataset.id}`, { method: 'PUT', body: { date: iso } });
          inp.value = fmtDatePl(iso);
          flashSaved(inp);
          toast(`Zmieniono datę na ${fmtDatePl(iso)}.`);
          if (expDateFrom || expDateTo) await loadRangeExpenses();
          await reload();
        } catch (err) { toast(err.message, 'err'); }
      });
    });

    document.querySelectorAll('.del-exp-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const exp = data.expenses.find(e => Number(e.id) === Number(btn.dataset.id));
        try {
          await api(`/api/expenses/${btn.dataset.id}`, { method: 'DELETE' });
          toast(
            exp ? `Usunięto: ${exp.description}` : 'Usunięto wydatek.',
            'warn',
            exp ? async () => {
              await api('/api/expenses', {
                method: 'POST',
                body: {
                  month: exp.month,
                  date: exp.date,
                  description: exp.description,
                  amount: exp.amount,
                  category_id: exp.category_id,
                  is_fwn: !!exp.is_fwn
                }
              });
              toast('Przywrócono wydatek.');
              await reload();
            } : null
          );
          await reload();
        } catch (err) { toast(err.message, 'err'); }
      });
    });

    document.querySelectorAll('.split-row-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const exp = data.expenses.find(e => Number(e.id) === Number(btn.dataset.id));
        if (exp) openSplitFromExpense(exp);
      });
    });
  }

  // --- RENDER TAB 2: BUDŻET & FWN ---
  function renderBudzet() {
    const s = data.summary;
    $('bKpiPlan').textContent = fmtPln(s.totalMonthlyPlan);
    $('bKpiSpent').textContent = fmtPln(s.totalExpensesWithFwnReserve);
    $('bKpiIncome').textContent = fmtPln(s.incomeTotal);
    $('bKpiDiff').textContent = (s.diff >= 0 ? '+' : '') + fmtPln(s.diff);
    $('bKpiDiff').style.color = s.diff >= 0 ? 'var(--success)' : 'var(--danger)';
    $('bKpiDiffSub').textContent = `Stopa oszczędności: ${fmtPct(s.savingsRatePct)}`;

    // Income Flow Bar
    const incDenom = Math.max(s.incomeTotal, s.regularNoInv + s.fwnDepositTotal + s.totalInvestRecommended, 1);
    const livingPct = Math.round((s.regularNoInv / incDenom) * 100);
    const fwnPctBar = Math.round((s.fwnDepositTotal / incDenom) * 100);
    const invPctBar = Math.max(0, 100 - livingPct - fwnPctBar);
    $('bInvestRateBadge').textContent = `Inwestowanie: ${fmtPct(s.investRatePct)}`;
    $('bSavingsRateBadge').textContent = `Łącznie z FWN: ${fmtPct(s.savingsRatePct)} (${fmtPln(s.savingsTotal)})`;
    $('bFlowBar').innerHTML = `
      <div style="width:${livingPct}%;background:var(--chart-4);" title="Wydatki bieżące: ${fmtPln(s.regularNoInv)} (${livingPct}%)"></div>
      <div style="width:${fwnPctBar}%;background:var(--chart-3);" title="FWN: ${fmtPln(s.fwnDepositTotal)} (${fwnPctBar}%)"></div>
      <div style="width:${invPctBar}%;background:var(--chart-1);" title="Inwestycje: ${fmtPln(s.totalInvestRecommended)} (${invPctBar}%)"></div>
    `;
    $('bFlowLegend').innerHTML = `
      <span class="legend-item"><span class="pill-dot" style="background:var(--chart-4);"></span> Wydatki bieżące: <strong>${fmtPln(s.regularNoInv)}</strong> (${livingPct}%)</span>
      <span class="legend-item"><span class="pill-dot" style="background:var(--chart-3);"></span> FWN: <strong>${fmtPln(s.fwnDepositTotal)}</strong> (${fwnPctBar}%)</span>
      <span class="legend-item"><span class="pill-dot" style="background:var(--chart-1);"></span> Inwestycje: <strong>${fmtPln(s.totalInvestRecommended)}</strong> (${invPctBar}%)</span>
    `;

    $('budgetMonthBadge').textContent = s.label;

    const rowsHtml = s.planRows.map(pr => {
      const pct = pr.pct;
      const fillW = Math.min(100, Math.max(0, pct));
      const color = pct > 100 ? 'var(--danger)' : pct >= 80 ? 'var(--warning)' : 'var(--success)';
      return `
        <tr>
          <td>${pillHtml(pr.name, pr.color)}</td>
          <td class="num muted">${fmtPln(pr.plan)}</td>
          <td class="num font-bold">${fmtPln(pr.spent)}</td>
          <td class="num" style="color:${pr.remaining < 0 ? 'var(--danger)' : 'var(--text)'};">${fmtPln(pr.remaining)}</td>
          <td>
            <div class="progress-row">
              <div class="progress-track"><div class="progress-fill" style="width:${fillW}%;background:${color};"></div></div>
              <span class="muted num" style="min-width:34px;font-size:11.5px;">${pct}%</span>
            </div>
          </td>
        </tr>
      `;
    });

    rowsHtml.push(`
      <tr style="background:var(--surface-alt);">
        <td>${pillHtml('FWN (odpis miesięczny)', '#f59e0b')}</td>
        <td class="num muted">${fmtPln(s.fwnPlanMonthly)}</td>
        <td class="num font-bold">${fmtPln(s.fwnPlanMonthly)}</td>
        <td class="num muted">0,00 zł</td>
        <td>
          <div class="progress-row">
            <div class="progress-track"><div class="progress-fill" style="width:100%;background:var(--chart-3);"></div></div>
            <span class="muted num" style="min-width:34px;font-size:11.5px;">100%</span>
          </div>
        </td>
      </tr>
    `);
    $('budgetTableBody').innerHTML = rowsHtml.join('');

    const totLeft = s.totalMonthlyPlan - s.totalExpensesWithFwnReserve;
    const totPct = s.totalMonthlyPlan > 0 ? Math.round((s.totalExpensesWithFwnReserve / s.totalMonthlyPlan) * 100) : 0;
    $('budgetTableFoot').innerHTML = `
      <tr>
        <td>PLAN MIESIĘCZNY</td>
        <td class="num">${fmtPln(s.totalMonthlyPlan)}</td>
        <td class="num">${fmtPln(s.totalExpensesWithFwnReserve)}</td>
        <td class="num" style="color:${totLeft < 0 ? 'var(--danger)' : 'var(--success)'};">${fmtPln(totLeft)}</td>
        <td class="num">${totPct}%</td>
      </tr>
    `;

    $('msStartBal').value = s.settings.start_balance.toFixed(2).replace('.', ',');
    $('msPrevFwn').value = s.settings.prev_fwn_balance.toFixed(2).replace('.', ',');
    $('msFwnPlan').value = s.settings.fwn_plan_monthly.toFixed(2).replace('.', ',');
    $('bSplitPctInput').value = s.surplusFwnPct;
    $('bSplitInvPct').textContent = 100 - s.surplusFwnPct;

    $('bIncome').textContent = '+' + fmtPln(s.incomeTotal);
    $('bRegNoInv').textContent = '−' + fmtPln(s.regularNoInv);
    $('bInvFixed').textContent = fmtPln(s.investedThisMonth ?? s.plannedInvSpent) + ' (poza budżetem)';
    if ($('bInvestedMonthVal')) $('bInvestedMonthVal').textContent = fmtPln(s.investedThisMonth ?? s.plannedInvSpent);
    if ($('bInvestRecVal')) $('bInvestRecVal').textContent = fmtPln(s.totalInvestRecommended);
    $('bDiff').textContent = (s.diff >= 0 ? '+' : '') + fmtPln(s.diff);
    $('bDiff').style.color = s.diff >= 0 ? 'var(--success)' : 'var(--danger)';

    document.querySelectorAll('#splitPresets .preset-chip').forEach(ch => {
      ch.classList.toggle('active', Number(ch.dataset.fwn) === Number(s.surplusFwnPct));
    });

    $('bSurplusFwn').textContent = fmtPln(s.surplusFwn);
    $('bSurplusInv').textContent = fmtPln(s.surplusInv);

    $('bFwnActual').textContent = '−' + fmtPln(s.fwnActualSpent);
    const fwnCount = s.fwnBreakdown.reduce((acc, b) => acc + b.count, 0);
    $('fwnCountTag').textContent = `${fwnCount} ${fwnCount === 1 ? 'wydatek' : 'wydatków'}`;
    $('bFwnSaldo').textContent = fmtPln(s.fwnSaldoAfterSpend);
    $('bFwnPlanAdd').textContent = '+' + fmtPln(s.fwnPlanMonthly);
    $('bFwnSurplusAdd').textContent = '+' + fmtPln(s.surplusFwn);
    const fwnDone = !!s.settings.fwn_transfer_done;
    document.querySelectorAll('.fwn-proj-tag').forEach(el => {
      el.textContent = fwnDone ? 'przelano ✓' : 'sugerowane (oczekuje)';
      el.className = `tag fwn-proj-tag ${fwnDone ? 'tag-ok' : 'tag-muted'}`;
    });
    if ($('bFwnActualStatus')) {
      $('bFwnActualStatus').textContent = fwnDone ? 'po przelewie ✓' : 'przed przelewem na koniec mies.';
      $('bFwnActualStatus').className = `tag ${fwnDone ? 'tag-ok' : 'tag-fwn'}`;
    }
    $('bFwnNext').textContent = fmtPln(s.fwnNextMonthActual ?? s.fwnNextMonth);
    if ($('bFwnProjectedRow')) {
      $('bFwnProjectedRow').classList.toggle('hidden', fwnDone);
      $('bFwnProjectedVal').textContent = fmtPln(s.fwnNextMonthProjected ?? s.fwnNextMonth);
      const net = s.fwnTransferNetIfPaidFromRor;
      $('bFwnProjectedLabel').textContent = net >= 0
        ? `Prognoza na koniec mies. (po przelaniu +${fmtPln(net)} na FWN)`
        : `Prognoza na koniec mies. (po wyrównaniu ${fmtPln(Math.abs(net))} z FWN na ROR)`;
    }
    const ceilBox = $('bFwnCeilingAlert');
    if (ceilBox) {
      const hasExcess = s.fwnExcessToCushion > 0;
      ceilBox.style.background = hasExcess ? 'rgba(16,185,129,0.09)' : 'var(--surface-alt)';
      ceilBox.style.border = hasExcess ? '1px solid rgba(16,185,129,0.28)' : '1px solid var(--border-subtle)';
      const prefill = hasExcess ? s.fwnExcessToCushion.toFixed(2).replace('.', ',') : '';
      const infoHtml = hasExcess
        ? `<strong>💡 Nadmiar FWN (${s.fwnAnnualRatioPct}% rocznej składki):</strong> FWN przekroczył próg 150% planu rocznego (${fmtPln(s.annualFwnPlan)}). Sugerowane przeniesienie do Poduszki: <strong>${fmtPln(s.fwnExcessToCushion)}</strong>.`
        : `<strong>Przeniesienie z FWN do Poduszki bezpieczeństwa:</strong> <span class="muted">aktualnie ${s.fwnAnnualRatioPct}% rocznej składki (${fmtPln(s.annualFwnPlan)}/rok)</span>`;
      ceilBox.innerHTML = `
        <div class="row-flex" style="justify-content:space-between;flex-wrap:wrap;gap:8px;">
          <div>${infoHtml}</div>
          <div class="row-flex" style="gap:6px;">
            <input id="fwnToCushionInput" type="text" inputmode="decimal" value="${prefill}" placeholder="Kwota (zł)" style="width:120px;text-align:right;" />
            <button type="button" id="fwnToCushionBtn" class="btn btn-sm ${hasExcess ? 'btn-success' : ''}">Przenieś do Poduszki</button>
          </div>
        </div>
      `;
      $('fwnToCushionBtn').addEventListener('click', async () => {
        const amt = parseNum($('fwnToCushionInput').value);
        if (Number.isNaN(amt) || amt <= 0) return toast('Podaj poprawną kwotę do przeniesienia.', 'err');
        if (!confirm(`Przenieść ${fmtPln(amt)} z FWN do Poduszki bezpieczeństwa?`)) return;
        await api(`/api/month-settings/${activeMonth}/fwn-to-cushion`, { method: 'POST', body: { amount: amt } });
        toast(`Przeniesiono ${fmtPln(amt)} z FWN do Poduszki bezpieczeństwa.`);
        await reload();
      });
    }

    // End of month transfers table
    const fwnNet = s.fwnTransferNetIfPaidFromRor;
    $('txFwnAmount').textContent = fwnNet >= 0 ? `+${fmtPln(fwnNet)}` : `−${fmtPln(Math.abs(fwnNet))}`;
    $('txFwnAmount').style.color = fwnNet >= 0 ? 'var(--success)' : 'var(--danger)';
    $('txFwnHint').textContent = fwnNet >= 0
      ? `Przelej na konto FWN (plan ${fmtPln(s.fwnPlanMonthly)} + nadw. ${fmtPln(s.surplusFwn)} − wydatki FWN ${fmtPln(s.fwnActualSpent)})`
      : `Przelej z konta FWN na ROR (wydatki FWN ${fmtPln(s.fwnActualSpent)} przekroczyły odpis ${fmtPln(s.fwnDepositTotal)})`;
    $('txFwnBookBtn').textContent = fwnNet >= 0 ? 'Zaksięguj wpłatę na FWN' : 'Wyrównaj z FWN na ROR';
    $('txFwnCheck').checked = !!s.settings.fwn_transfer_done;
    $('txFwnRow').classList.toggle('row-done', !!s.settings.fwn_transfer_done);
    $('txFwnBookBtn').disabled = !!s.settings.fwn_transfer_done;

    $('txInvAmount').textContent = fmtPln(s.totalInvestRecommended);
    $('txInvHint').textContent = `Stała kwota (${fmtPln(s.invPlanMonthly)}) + nadwyżka (${fmtPln(s.surplusInv)})`;
    $('txInvCheck').checked = !!s.settings.invest_transfer_done;
    $('txInvRow').classList.toggle('row-done', !!s.settings.invest_transfer_done);

    // FWN breakdown (clean plain list inside Rachunek FWN)
    const fwnList = $('fwnSubList');
    if (!s.fwnBreakdown.length) {
      fwnList.innerHTML = '';
      fwnList.classList.add('hidden');
    } else {
      fwnList.classList.remove('hidden');
      fwnList.innerHTML = s.fwnBreakdown.map(b => `
        <div class="ledger-fwn-item">
          <span>${esc(b.name)} (${b.count})</span>
          <span class="num">${fmtPln(b.total)}</span>
        </div>
      `).join('');
    }

    renderBudgetTrendChart();
    renderPlanHistoryTable();
    loadPeriodSummary();
  }

  async function loadPeriodSummary() {
    const year = activeMonth.slice(0, 4);
    try {
      const res = await api(`/api/period-summary?granularity=${encodeURIComponent(periodGranularity)}&year=${encodeURIComponent(year)}`);
      renderPeriodSummaryTable(res);
    } catch (_) {}
  }

  function renderPeriodSummaryTable(res) {
    document.querySelectorAll('#periodGranSeg button').forEach(b => b.classList.toggle('active', b.dataset.val === periodGranularity));
    const tbl = $('periodSummaryTable');
    if (!res || !res.columns || !res.columns.length) {
      tbl.innerHTML = '<tbody><tr><td class="empty-state">Brak danych do zestawienia.</td></tr></tbody>';
      return;
    }
    const cols = res.columns;
    const thead = `<thead><tr><th>Kategoria</th>` +
      cols.map(c => `<th class="num ${c.month ? 'clickable-col' : ''}" ${c.month ? `data-goto-month="${c.month}" title="Przejdź do ${esc(c.month)}"` : ''}>${esc(c.label)}</th>`).join('') +
      `<th class="num">Średnia</th></tr></thead>`;

    const avgOf = (vals) => vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : 0;
    const catRows = res.categories.map(cat => {
      const vals = cols.map(c => c.byCat[cat.id] || 0);
      return `<tr><td>${pillHtml(cat.name, cat.color)}</td>` +
        vals.map(v => `<td class="num ${v === 0 ? 'muted' : ''}">${v > 0 ? fmtPln(v) : '—'}</td>`).join('') +
        `<td class="num muted">${fmtPln(avgOf(vals))}</td></tr>`;
    }).join('');

    const regRow = `<tr class="ledger-subtotal"><td><strong>Wydatki bieżące</strong></td>` +
      cols.map(c => `<td class="num"><strong>${fmtPln(c.regularTotal)}</strong></td>`).join('') +
      `<td class="num"><strong>${fmtPln(avgOf(cols.map(c => c.regularTotal)))}</strong></td></tr>`;

    const fwnRow = `<tr><td>Wydatki z FWN</td>` +
      cols.map(c => `<td class="num">${fmtPln(c.fwnSpent)}</td>`).join('') +
      `<td class="num muted">${fmtPln(avgOf(cols.map(c => c.fwnSpent)))}</td></tr>`;

    const incRow = `<tr><td>Przychody</td>` +
      cols.map(c => `<td class="num text-success"><strong>${c.incomeTotal > 0 ? fmtPln(c.incomeTotal) : '—'}</strong></td>`).join('') +
      `<td class="num text-success">${fmtPln(avgOf(cols.map(c => c.incomeTotal)))}</td></tr>`;

    const diffRow = `<tr class="ledger-total"><td>Bilans (Przychód − Wyd.)</td>` +
      cols.map(c => `<td class="num" style="color:${c.diff >= 0 ? 'var(--success)' : 'var(--danger)'};">${c.diff >= 0 ? '+' : ''}${fmtPln(c.diff)}</td>`).join('') +
      `<td class="num">${fmtPln(avgOf(cols.map(c => c.diff)))}</td></tr>`;

    tbl.innerHTML = `${thead}<tbody>${catRows}${regRow}${fwnRow}${incRow}${diffRow}</tbody>`;
    tbl.querySelectorAll('[data-goto-month]').forEach(th => {
      th.addEventListener('click', () => { activeMonth = th.dataset.gotoMonth; reload(); });
    });
  }

  function renderBudgetTrendChart() {
    const box = $('budgetTrendChart');
    const items = data.monthlyTrend || [];
    if (!items.length) {
      box.innerHTML = '<div class="empty-state">Brak danych do narysowania trendu.</div>';
      return;
    }
    const W = 860, H = 185, padL = 48, padR = 16, padT = 14, padB = 28;
    const maxV = Math.max(...items.flatMap(i => [i.planTotal, i.regularSpent + i.fwnSpent])) * 1.15 || 1000;
    const yAt = v => padT + (1 - v / maxV) * (H - padT - padB);
    const slotW = (W - padL - padR) / items.length;
    const barW = Math.min(26, Math.max(12, slotW * 0.22));

    const grid = [0, 0.25, 0.5, 0.75, 1].map(t => {
      const y = padT + t * (H - padT - padB);
      const val = maxV * (1 - t);
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--border-subtle)" stroke-width="0.7" stroke-dasharray="2,3"/>
              <text x="${padL - 8}" y="${(y + 3).toFixed(1)}" text-anchor="end" fill="var(--text-muted)" font-size="9.5">${(val / 1000).toFixed(1)}k</text>`;
    }).join('');

    const planPts = [];
    const bars = items.map((it, i) => {
      const cx = padL + i * slotW + slotW / 2;
      const xSpent = cx - barW / 2;
      const yPlan = yAt(it.planTotal);
      planPts.push({ cx, yPlan, it });
      const yReg = yAt(it.regularSpent);
      const hReg = (H - padB) - yReg;
      const yFwnTop = yAt(it.regularSpent + it.fwnSpent);
      const hFwn = Math.max(0, yReg - yFwnTop);

      return `
        <rect x="${xSpent.toFixed(1)}" y="${yReg.toFixed(1)}" width="${barW}" height="${Math.max(0, hReg).toFixed(1)}" rx="2.5" fill="var(--chart-1)">
          <title>${esc(it.label)} — Bieżące: ${fmtPln(it.regularSpent)} (Plan: ${fmtPln(it.planTotal)})</title>
        </rect>
        ${hFwn > 0 ? `<rect x="${xSpent.toFixed(1)}" y="${yFwnTop.toFixed(1)}" width="${barW}" height="${hFwn.toFixed(1)}" rx="2.5" fill="var(--chart-3)"><title>${esc(it.label)} — FWN: ${fmtPln(it.fwnSpent)}</title></rect>` : ''}
        <text x="${cx.toFixed(1)}" y="${H - 9}" text-anchor="middle" fill="var(--text-muted)" font-size="9.5">${esc(it.month.slice(2))}</text>
      `;
    }).join('');

    const planLine = `<polyline points="${planPts.map(p => `${p.cx.toFixed(1)},${p.yPlan.toFixed(1)}`).join(' ')}" fill="none" stroke="var(--danger)" stroke-width="1.4" stroke-dasharray="4,3"/>`;
    const planDots = planPts.map(p => `<circle cx="${p.cx.toFixed(1)}" cy="${p.yPlan.toFixed(1)}" r="2.2" fill="var(--danger)"><title>${esc(p.it.label)} — Plan (próg): ${fmtPln(p.it.planTotal)}</title></circle>`).join('');

    box.innerHTML = `<svg viewBox="0 0 ${W} ${H}">${grid}${bars}${planLine}${planDots}</svg>`;
  }

  function renderPlanHistoryTable() {
    const allRows = data.planHistory || [];
    const btn = $('toggleAllHistoryBtn');
    const body = $('planHistoryBody');
    if (!allRows.length) {
      btn.classList.add('hidden');
      body.innerHTML = '<tr><td colspan="5" class="center muted" style="padding:18px;">Brak zapisanych zmian norm.</td></tr>';
      return;
    }
    const visible = showAllHistory ? allRows : allRows.slice(0, 8);
    btn.classList.toggle('hidden', allRows.length <= 8);
    btn.textContent = showAllHistory ? 'Pokaż mniej' : `Pokaż wszystkie (${allRows.length})`;

    body.innerHTML = visible.map(h => {
      const delta = Number(h.new_plan) - Number(h.old_plan);
      const isBase = Number(h.old_plan) === 0 && h.category_name === 'PLAN MIESIĘCZNY';
      const deltaHtml = isBase
        ? `<span class="tag tag-muted">Start</span>`
        : `<span style="color:${delta > 0 ? 'var(--warning)' : 'var(--success)'};font-weight:700;">${delta > 0 ? '+' : ''}${fmtPln(delta)}</span>`;
      return `
        <tr>
          <td class="muted" style="white-space:nowrap;">${esc(h.effective_month)}</td>
          <td><strong>${esc(h.category_name)}</strong></td>
          <td class="num">${isBase ? fmtPln(h.new_plan) : `${fmtPln(h.old_plan)} → ${deltaHtml}`}</td>
          <td class="num font-bold">${fmtPln(h.total_plan_after)}</td>
          <td class="muted" style="font-size:12px;">${esc(h.reason || '—')}</td>
        </tr>
      `;
    }).join('');
  }

  async function loadBudgetSuggestions(months) {
    sugMonths = months;
    document.querySelectorAll('#sugMonthsSeg button').forEach(b => b.classList.toggle('active', Number(b.dataset.m) === sugMonths));
    const res = await api(`/api/budget-suggestions?months=${sugMonths}`);
    lastSuggestions = res;
    $('sugAvgHeader').textContent = res.monthsAnalyzed ? `Średnia (${res.monthsAnalyzed} mies.)` : 'Średnia wydatków';

    const list = $('normyInputsList');
    list.innerHTML = res.suggestions.map(s => {
      const sugBadge = s.status === 'raise'
        ? `<span class="tag tag-fwn">↑ ${fmtPln(s.suggested_plan)}</span>`
        : s.status === 'lower'
          ? `<span class="tag tag-ok">↓ ${fmtPln(s.suggested_plan)}</span>`
          : `<span class="tag tag-muted">OK</span>`;
      const inputAttr = s.is_fwn ? 'class="inline-edit" id="normyFwnInp"' : `class="inline-edit normy-cat-inp" data-id="${s.category_id}"`;
      return `
        <tr>
          <td>${pillHtml(s.name, s.color)}</td>
          <td class="num muted">${fmtPln(s.current_plan)}</td>
          <td class="num">${fmtPln(s.avg_spent)}</td>
          <td class="center">${sugBadge}</td>
          <td class="num"><input type="text" ${inputAttr} data-suggested="${s.suggested_plan}" style="width:112px;" value="${Number(s.current_plan).toFixed(2).replace('.', ',')}" /></td>
        </tr>
      `;
    }).join('');

    const updatePreview = () => {
      let sum = 0;
      document.querySelectorAll('.normy-cat-inp').forEach(inp => { sum += (parseNum(inp.value) || 0); });
      const fwnEl = $('normyFwnInp');
      if (fwnEl) sum += (parseNum(fwnEl.value) || 0);
      const oldSum = data.summary.totalMonthlyPlan;
      const diff = Math.round((sum - oldSum) * 100) / 100;
      const diffTxt = Math.abs(diff) > 0.005 ? ` (${diff > 0 ? '+' : ''}${fmtPln(diff)})` : ' (bez zmian)';
      $('normyTotalPreview').textContent = `${fmtPln(oldSum)} → ${fmtPln(sum)}${diffTxt}`;
    };
    list.querySelectorAll('input').forEach(inp => inp.addEventListener('input', updatePreview));
    updatePreview();
  }

  async function openNormyModal() {
    $('normyReason').value = '';
    $('normyModal').classList.remove('hidden');
    await loadBudgetSuggestions(sugMonths);
  }

  // --- RENDER TAB 3: INWESTYCJE (myFund.pl + Finansowa Forteca) ---
  function renderInwestycje() {
    const inv = data.investments;
    const m = inv.metrics;
    const p = inv.periods;
    const valClass = (v) => (v === null || v === undefined || Math.abs(Number(v)) < 0.005 ? 'val-zero' : Number(v) > 0 ? 'val-pos' : 'val-neg');
    const fmtSignPct = (v) => v === null || v === undefined ? '—' : `${Math.abs(v) < 0.005 ? '' : v > 0 ? '+' : ''}${fmtPct(v)}`;
    const fmtSignPln = (v) => `${Math.abs(v) < 0.005 ? '' : v > 0 ? '+' : ''}${fmtPln(v)}`;

    const kpis = [
      { title: 'Zwrot strategii (TWR)', val: fmtSignPct(m.twrPct), cls: valClass(m.twrPct), sub: 'niezależny od momentów wpłat', tip: 'Time-Weighted Return — stopa zwrotu ważona czasem' },
      { title: 'Zwrot roczny (XIRR)', val: fmtSignPct(m.xirrPct), cls: valClass(m.xirrPct), sub: 'z uwzględnieniem dat wpłat', tip: 'Money-Weighted Return — roczna stopa zwrotu ważona kapitałem' },
      { title: 'Zwrot realny', val: fmtSignPct(m.realReturnPct), cls: valClass(m.realReturnPct), sub: `po inflacji CPI ${m.cpiAnnual.toFixed(1).replace('.', ',')}%`, tip: 'Stopa zwrotu skorygowana o przyjętą inflację roczną' },
      { title: 'Zysk (ost. mies.)', val: p.monthly.hasData ? fmtSignPln(p.monthly.profit_pln) : '—', cls: p.monthly.hasData ? valClass(p.monthly.profit_pln) : 'val-zero', sub: p.quarterly.hasData ? `kwart.: ${fmtSignPln(p.quarterly.profit_pln)}` : 'wymaga min. 2 snapshotów', tip: 'Zmiana wartości portfela po odjęciu nowych wpłat' },
      { title: 'Zysk łącznie', val: fmtSignPln(inv.totals.return_pln), cls: valClass(inv.totals.return_pln), sub: `netto: ${fmtPln(inv.totals.return_net_pln)} (IKE/IKZE/OKI 0%)`, tip: 'Różnica między aktualną wartością a wkładem od początku' }
    ];
    $('invPeriodKpis').innerHTML = kpis.map(k => `
      <div class="kpi-cell">
        <div class="kpi-label">${esc(k.title)} <span class="help-tip" data-tip="${esc(k.tip)}">?</span></div>
        <div class="kpi-val ${k.cls}">${esc(k.val)}</div>
        <div class="kpi-sub">${esc(k.sub)}</div>
      </div>
    `).join('');

    syncSegmented('#invWrapperSeg', invWrapperFilter);
    syncSegmented('#invModeSeg', invMode);
    document.querySelectorAll('#invDepositTargetSeg button').forEach(b => {
      const isOn = invDepositTargets.has(b.dataset.val);
      b.classList.toggle('active', isOn);
      b.classList.toggle('btn-primary', isOn);
    });
    syncSegmented('#invHorizonSeg', invHorizonFilter);
    syncSegmented('#invGroupSeg', invGroupByName ? 'grouped' : 'split');
    $('invCpiInput').value = String(inv.settings.cpi_annual).replace('.', ',');
    $('invBandInput').value = String(inv.settings.rebalance_band_pp).replace('.', ',');

    const contextHints = {
      all: 'Widok: wszystkie konta — limity IKE, IKZE i planowany próg OKI prezentowane są łącznie.',
      standard: 'Widok: konto zwykłe (podatek Belki 19% od zysku). Limity poniżej dotyczą kont ulgowych.',
      ike: 'Widok: IKE — podświetlono Twój roczny limit IKE; pozostałe karty są informacyjne.',
      ikze: 'Widok: IKZE — podświetlono Twój roczny limit IKZE; pozostałe karty są informacyjne.',
      oki: 'Widok: OKI (przyszłe) — podświetlono planowany próg 100 000 zł; pozostałe limity są informacyjne.'
    };
    const hintEl = $('invContextHint');
    if (hintEl) hintEl.textContent = contextHints[invWrapperFilter] || '';

    // IKE / IKZE / OKI Annual Limits (3-row structured cards linked to active account filter)
    const lim = inv.limits;
    const limitCards = [
      { keyId: 'ike', key: `IKE (${lim.year})`, badge: '<span class="tag tag-ok">0% Belki</span>', data: lim.ike, color: 'var(--success)', desc: 'Limit rocznych wpłat. Brak podatku Belki po spełnieniu warunków wypłaty.' },
      { keyId: 'ikze', key: `IKZE (${lim.year})`, badge: '<span class="tag tag-ok">PIT + 0%</span>', data: lim.ikze, color: 'var(--primary)', desc: 'Limit rocznych wpłat. Odliczenie od podatku PIT oraz 0% Belki przy rebalancingu.' }
    ];
    if (lim.oki) {
      const oki = lim.oki;
      const okiDesc = oki.excessValue > 0
        ? `Przekroczono limit o ${fmtPln(oki.excessValue)} — szac. podatek ${oki.assetTaxRate}%: ${fmtPln(oki.estimatedAnnualAssetTax)}/rok.`
        : `0% Belki w limicie 100 tys. zł (w tym maks. 25 tys. zł na obligacje skarbowe/lokaty).`;
      limitCards.push({
        keyId: 'oki',
        key: 'OKI (2027+)',
        badge: oki.excessValue > 0 ? '<span class="tag tag-bad">Nadwyżka 0,85%</span>' : '<span class="tag tag-ok">0% Belki</span>',
        data: oki,
        color: oki.excessValue > 0 ? 'var(--danger)' : 'var(--primary)',
        desc: okiDesc,
        isOki: true
      });
    }
    $('invLimitsGrid').innerHTML = limitCards.map(l => {
      const isActive = invWrapperFilter === l.keyId;
      const isDimmed = invWrapperFilter !== 'all' && invWrapperFilter !== 'standard' && !isActive;
      const okiSubHtml = l.isOki ? `
        <div class="row-flex" style="justify-content:space-between;font-size:11px;margin-top:2px;">
          <span class="muted">Sub-limit oblig./got.:</span>
          <strong class="${l.data.savingsUsed > l.data.savingsLimit ? 'text-danger' : ''}">${fmtPln(l.data.savingsUsed)} / ${fmtPln(l.data.savingsLimit)}</strong>
        </div>
        <div class="progress-track" style="height:4px;min-height:4px;max-height:4px;"><div class="progress-fill" style="width:${Math.min(100, l.data.savingsPct || 0)}%;background:${l.data.savingsUsed > l.data.savingsLimit ? 'var(--danger)' : 'var(--warning)'};"></div></div>` : '';
      return `
        <div class="limit-card ${isActive ? 'is-active' : isDimmed ? 'is-dimmed' : ''}">
          <div class="row-flex" style="justify-content:space-between;gap:6px;flex-wrap:nowrap;">
            <span class="row-flex" style="gap:5px;white-space:nowrap;">
              <strong style="font-size:12.5px;">${esc(l.key)}</strong>${l.badge}
              <span class="help-tip" data-tip="${esc(l.desc)}">?</span>
            </span>
            <span class="num" style="font-size:12px;white-space:nowrap;">
              <strong>${fmtPln(l.data.used)}</strong> <span class="muted">/ ${fmtPln(l.data.limit)} (${fmtPct(l.data.pct)})</span>
            </span>
          </div>
          <div class="progress-track"><div class="progress-fill" style="width:${l.data.pct}%;background:${l.color};"></div></div>
          ${okiSubHtml}
        </div>
      `;
    }).join('');

    const histEl = $('invLimitsHistory');
    if (histEl) {
      const hist = (lim.history || []);
      histEl.classList.toggle('hidden', hist.length === 0);
      if (hist.length > 0) {
        histEl.innerHTML = `<span class="muted">Historia wpłat IKE/IKZE wg lat:</span> ` + hist.map(h =>
          `<span class="tag tag-muted">${esc(h.year)}: IKE ${fmtPln(h.ike)} · IKZE ${fmtPln(h.ikze)}</span>`
        ).join('');
      }
    }

    const hGrid = $('invHorizonGrid');
    if (hGrid && Array.isArray(inv.horizonSummary)) {
      hGrid.innerHTML = inv.horizonSummary.map(h => `
        <div class="horizon-card ${invHorizonFilter === h.key ? 'active' : ''}" data-horizon="${esc(h.key)}" title="Kliknij, aby filtrować portfel wg horyzontu">
          <div class="row-flex" style="justify-content:space-between;">
            <strong style="font-size:12.5px;">${esc(h.label)}</strong>
            <span class="tag tag-muted">${fmtPct(h.pct)}</span>
          </div>
          <div style="font-size:17px;font-weight:700;margin:4px 0;" class="num">${fmtPln(h.value)}</div>
          <div class="muted" style="font-size:11px;line-height:1.35;">${esc(h.hint)}</div>
        </div>
      `).join('');
      hGrid.querySelectorAll('.horizon-card').forEach(card => {
        card.addEventListener('click', () => {
          invHorizonFilter = invHorizonFilter === card.dataset.horizon ? 'all' : card.dataset.horizon;
          reload();
        });
      });
    }

    const taxBar = $('invTaxOptBar');
    if (taxBar && inv.taxOptimization) {
      const tx = inv.taxOptimization;
      const st = data.strategy;
      const stHorLabels = { fwn_short: '0–2l FWN', medium_5_10: '5–10l Średni', long_retire: '10+l Emeryt.' };
      const stHint = st && st.underweightedHorizon && st.underweightedHorizon !== 'all'
        ? `Wg Strategii najbardziej niedoważony portfel: <strong>${esc(stHorLabels[st.underweightedHorizon] || st.underweightedHorizon)}</strong> · sugerowane konto: <strong>${esc(wrapperLabel(st.recommendedWrapper))}</strong>.`
        : '';
      taxBar.classList.remove('hidden');
      taxBar.innerHTML = `
        <div class="row-flex" style="gap:10px;flex-wrap:wrap;justify-content:space-between;">
          <div>
            <strong>Optymalizacja podatkowa OKI / IKE / IKZE:</strong> ${esc(tx.advice)}
            ${stHint ? `<div style="margin-top:4px;">${stHint}</div>` : ''}
          </div>
          <div class="row-flex" style="gap:8px;flex-wrap:wrap;">
            ${st ? `<button type="button" id="invApplyStrategyBtn" class="btn btn-sm btn-primary" title="Ustaw horyzont i docelowe konto wpłat zgodnie z Twoją kartą Strategia">⚡ Dopasuj wg Strategii</button>` : ''}
            <span class="tag tag-ok">Chroniony Belka: ${fmtPln(tx.belkaSavedPln)}</span>
            ${tx.potentialBelkaPln > 0 ? `<span class="tag tag-muted">Potencjalny Belka (Zwykłe): ${fmtPln(tx.potentialBelkaPln)}</span>` : ''}
          </div>
        </div>
      `;
      if ($('invApplyStrategyBtn') && st) {
        $('invApplyStrategyBtn').addEventListener('click', () => {
          const w = st.recommendedWrapper || 'all';
          invDepositTargets = w === 'all' ? new Set(['standard', 'ike', 'ikze', 'oki']) : new Set([w]);
          invHorizonFilter = st.underweightedHorizon || 'all';
          reload();
          toast('Dopasowano portfel i konto wpłat wg Twojej Strategii.');
        });
      }
    }

    const sumW = inv.totals.target_weight;
    const warn = $('invWeightWarn');
    const byHorizon = {};
    inv.assets.forEach(a => {
      const h = a.horizon || 'medium_5_10';
      byHorizon[h] = (byHorizon[h] || 0) + Number(a.target_weight || 0);
    });
    const horSums = Object.values(byHorizon);
    const eachHorizon100 = invHorizonFilter === 'all' && horSums.length > 1 && horSums.every(w => Math.abs(w - 100) < 0.1 || Math.abs(w) < 0.05);
    if (inv.assets.length === 0 || Math.abs(sumW - 100) < 0.05) {
      warn.classList.add('hidden');
    } else if (eachHorizon100) {
      warn.classList.remove('hidden');
      warn.className = 'tag tag-ok';
      warn.textContent = `${horSums.filter(w => w > 0.05).length} portfele · każdy 100%`;
    } else {
      warn.classList.remove('hidden');
      warn.className = 'tag tag-bad';
      warn.textContent = `Suma wag: ${fmtPct(sumW)} (cel 100%)`;
    }

    const bandAlert = $('invBandAlert');
    bandAlert.classList.toggle('hidden', m.outsideBandCount === 0);
    bandAlert.textContent = `Poza korytarzem ±${inv.settings.rebalance_band_pp} p.p.: ${m.outsideBandCount} akt.`;

    if (inv.assets.length === 0) {
      $('invTableBody').innerHTML = `
        <tr>
          <td colspan="11">
            <div class="inv-empty-cta">
              <strong>${invWrapperFilter === 'all' ? 'Brak klas aktywów w portfelu' : `Brak klas aktywów na koncie „${esc(wrapperLabel(invWrapperFilter))}”`}</strong>
              <p>Dodaj pierwszą pozycję na tym koncie lub przełącz filtr na „Wszystkie”, aby zobaczyć cały portfel.</p>
              <button type="button" id="invEmptyAddAssetBtn" class="btn btn-sm btn-primary">+ Dodaj klasę aktywów</button>
            </div>
          </td>
        </tr>
      `;
      const emptyBtn = $('invEmptyAddAssetBtn');
      if (emptyBtn) emptyBtn.addEventListener('click', () => openAssetModal(null));
    } else {
      const renderSingleAssetRow = (a, isSubRow = false) => {
        const actClass = a.action === 'KUP' ? 'tag-ok' : a.action === 'SPRZEDAJ' ? 'tag-bad' : 'tag-muted';
        const retCls = valClass(a.return_pln);
        const trCls = valClass(a.trade_amount);
        const devSign = a.weight_deviation > 0.05 ? '+' : '';
        return `
          <tr data-asset-id="${a.id}" class="${isSubRow ? 'inv-sub-row' : ''}" style="${isSubRow ? 'background:rgba(148,163,184,0.06);' : ''}">
            <td>
              <div class="inv-asset-cell" style="${isSubRow ? 'padding-left:18px;' : ''}">
                <div class="row-flex" style="gap:6px;flex-wrap:nowrap;">
                  <span class="pill-dot" style="background:${a.color || '#3b82f6'};"></span>
                  <span class="inv-asset-name">${esc(a.name)}</span>
                </div>
                <div class="wrapper-row">
                  <span class="wrapper-badge ${a.account_wrapper}">${wrapperLabel(a.account_wrapper)}</span>
                  <span class="tag tag-muted" style="font-size:10px;padding:1px 5px;">${a.horizon === 'fwn_short' ? '0–2l' : a.horizon === 'medium_5_10' ? '5–10l' : '10+l'}</span>
                  ${a.account_wrapper === 'oki' ? `<span class="tag ${a.belka_exempt ? 'tag-muted' : 'tag-bad'}" style="font-size:10px;padding:1px 5px;">${a.asset_kind === 'bonds_treasury' || a.asset_kind === 'savings' ? '25k' : (a.asset_kind === 'equity_foreign' || (a.asset_kind === 'etf_pl' && (a.pl_share_pct ?? 100) < 50)) ? 'Poza ulgą' : '100k'}</span>` : ''}
                  <button type="button" class="btn-link-xs edit-asset-btn" data-id="${a.id}">Edytuj</button>
                  <button type="button" class="btn-link-xs add-on-other-acc-btn" data-id="${a.id}" title="Dodaj tę samą klasę aktywów na innym koncie (np. IKE, IKZE lub OKI)">+ Inne konto</button>
                </div>
              </div>
            </td>
            <td class="num muted" title="Wyliczane automatycznie z wpłat/transakcji (zmiana przez „Wpisz odczyt / wpłatę” lub „Edytuj”)">${fmtPln(a.contributed_total)}</td>
            <td class="num muted" title="Wyliczane automatycznie z wpłat w kwartale">${fmtPln(a.contributed_quarter)}</td>
            <td class="num font-bold" title="Aktualizuj przez „📊 Wpisz odczyt / wpłatę” lub operację w dzienniku">${fmtPln(a.current_value)}</td>
            <td class="num font-bold">${fmtPln(a.value_after)}</td>
            <td class="num ${retCls}" style="line-height:1.25;">
              <strong>${a.contributed_total > 0 ? fmtSignPct(a.return_pct) : '—'}</strong><br/>
              <span style="font-size:11px;">${fmtSignPln(a.return_pln)}</span>
            </td>
            <td class="num">${fmtPct(a.weight_after)}</td>
            <td class="num"><input type="text" class="inline-edit inv-field" data-field="target_weight" value="${a.target_weight.toFixed(1).replace('.', ',')}" /></td>
            <td class="num ${a.outside_band ? 'band-alert' : 'muted'}" title="${a.outside_band ? 'Poza korytarzem rebalancingu!' : 'W normie'}">
              ${Math.abs(a.weight_deviation) < 0.05 ? '0,0' : `${devSign}${a.weight_deviation.toFixed(1).replace('.', ',')}`}${a.outside_band ? ' !' : ''}
            </td>
            <td class="num" style="line-height:1.35;">
              <span class="font-bold ${trCls}">${Math.abs(a.trade_amount) < 0.005 ? '0,00\u00A0zł' : fmtSignPln(a.trade_amount)}</span><br/>
              <span class="tag ${actClass}" style="margin-top:2px;">${a.action}</span>
              <button type="button" class="btn btn-sm quick-buy-btn" data-id="${a.id}" data-amt="${a.trade_amount > 0.5 ? a.trade_amount.toFixed(2) : ''}" style="padding:1px 6px;font-size:11px;margin-top:3px;">+ Kup</button>
            </td>
            <td class="center"><button type="button" class="btn btn-danger-ghost del-asset-btn" data-id="${a.id}" title="Usuń klasę aktywów" aria-label="Usuń klasę aktywów" style="padding:3px 6px;">×</button></td>
          </tr>
        `;
      };

      if (!invGroupByName) {
        $('invTableBody').innerHTML = inv.assets.map(a => renderSingleAssetRow(a, false)).join('');
      } else {
        const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
        const groupsMap = new Map();
        for (const a of inv.assets) {
          const key = String(a.name || '').trim().toLowerCase();
          if (!groupsMap.has(key)) {
            groupsMap.set(key, {
              key,
              name: String(a.name || '').trim(),
              color: a.color || '#3b82f6',
              sources: [],
              accounts: [],
              contributed_total: 0,
              contributed_quarter: 0,
              current_value: 0,
              target_weight: 0
            });
          }
          const g = groupsMap.get(key);
          g.sources.push(a);
          if (!g.accounts.includes(a.account_wrapper)) g.accounts.push(a.account_wrapper);
          g.contributed_total = round2(g.contributed_total + a.contributed_total);
          g.contributed_quarter = round2(g.contributed_quarter + a.contributed_quarter);
          g.current_value = round2(g.current_value + a.current_value);
          g.target_weight = round2(g.target_weight + a.target_weight);
        }
        const groups = Array.from(groupsMap.values());
        const safeDep = round2(Math.max(0, Number(inv.deposit) || 0));
        const totCur = round2(groups.reduce((s, g) => s + g.current_value, 0));
        const totAfter = round2(totCur + safeDep);
        const trades = computeRebalanceTrades(groups, safeDep, invMode);
        const bandPp = inv.settings.rebalance_band_pp;

        const infoBanner = groups.every(g => g.sources.length === 1)
          ? `<tr><td colspan="11" class="muted" style="font-size:12px;padding:8px 12px;background:var(--surface-alt);">Brak pozycji o tej samej nazwie na różnych kontach — wyświetlono pojedyncze aktywa.</td></tr>`
          : '';

        $('invTableBody').innerHTML = infoBanner + groups.map((g, idx) => {
          if (g.sources.length === 1) return renderSingleAssetRow(g.sources[0], false);
          const trade = trades[idx];
          const valAfter = round2(g.current_value + trade);
          const retPln = round2(g.current_value - g.contributed_total);
          const retPct = g.contributed_total > 0 ? round2((retPln / g.contributed_total) * 100) : 0;
          const wAfter = totAfter > 0 ? round2((valAfter / totAfter) * 100) : 0;
          const wDev = round2(wAfter - g.target_weight);
          const outBand = Math.abs(wDev) >= bandPp;
          const action = trade > 0.5 ? 'KUP' : trade < -0.5 ? 'SPRZEDAJ' : 'TRZYMAJ';
          const actClass = action === 'KUP' ? 'tag-ok' : action === 'SPRZEDAJ' ? 'tag-bad' : 'tag-muted';
          const retCls = valClass(retPln);
          const trCls = valClass(trade);
          const devSign = wDev > 0.05 ? '+' : '';
          const isExpanded = expandedAssetGroups.has(g.key);

          const groupRow = `
            <tr data-group-key="${esc(g.key)}">
              <td>
                <div class="inv-asset-cell">
                  <div class="row-flex" style="gap:6px;flex-wrap:nowrap;">
                    <span class="pill-dot" style="background:${g.color};"></span>
                    <span class="inv-asset-name">${esc(g.name)}</span>
                    <span class="tag tag-muted" style="font-size:10px;padding:1px 5px;">${g.sources.length} źródła</span>
                  </div>
                  <div class="wrapper-row">
                    ${g.accounts.map(w => `<span class="wrapper-badge ${w}">${wrapperLabel(w)}</span>`).join('')}
                    <button type="button" class="btn-link-xs toggle-asset-group-btn" data-key="${esc(g.key)}">${isExpanded ? 'Zwiń składowe' : 'Rozwiń składowe'}</button>
                  </div>
                </div>
              </td>
              <td class="num muted">${fmtPln(g.contributed_total)}</td>
              <td class="num muted">${fmtPln(g.contributed_quarter)}</td>
              <td class="num font-bold">${fmtPln(g.current_value)}</td>
              <td class="num font-bold">${fmtPln(valAfter)}</td>
              <td class="num ${retCls}" style="line-height:1.25;">
                <strong>${g.contributed_total > 0 ? fmtSignPct(retPct) : '—'}</strong><br/>
                <span style="font-size:11px;">${fmtSignPln(retPln)}</span>
              </td>
              <td class="num">${fmtPct(wAfter)}</td>
              <td class="num">${fmtPct(g.target_weight)}</td>
              <td class="num ${outBand ? 'band-alert' : 'muted'}" title="${outBand ? 'Poza korytarzem rebalancingu!' : 'W normie'}">
                ${Math.abs(wDev) < 0.05 ? '0,0' : `${devSign}${wDev.toFixed(1).replace('.', ',')}`}${outBand ? ' !' : ''}
              </td>
              <td class="num" style="line-height:1.35;">
                <span class="font-bold ${trCls}">${Math.abs(trade) < 0.005 ? '0,00\u00A0zł' : fmtSignPln(trade)}</span><br/>
                <span class="tag ${actClass}" style="margin-top:2px;">${action}</span>
              </td>
              <td class="center muted" title="Rozwiń składowe, aby edytować lub usunąć pojedynczą pozycję">Σ</td>
            </tr>
          `;
          return groupRow + (isExpanded ? g.sources.map(s => renderSingleAssetRow(s, true)).join('') : '');
        }).join('');
      }
    }

    const t = inv.totals;
    $('invTableFoot').innerHTML = `
      <tr>
        <td>RAZEM</td>
        <td class="num">${fmtPln(t.contributed_total)}</td>
        <td class="num">${fmtPln(t.contributed_quarter)}</td>
        <td class="num">${fmtPln(t.current_value)}</td>
        <td class="num">${fmtPln(t.value_after)}</td>
        <td class="num ${valClass(t.return_pln)}">${t.contributed_total > 0 ? fmtSignPct(t.return_pct) : '—'}</td>
        <td class="num">${t.current_value > 0 || inv.deposit > 0 ? '100,0%' : '—'}</td>
        <td class="num">${fmtPct(t.target_weight)}</td>
        <td class="num muted">—</td>
        <td class="num ${t.total_trades_buy > 0.005 ? 'val-pos' : 'val-zero'}">${t.total_trades_buy > 0.005 ? '+' : ''}${fmtPln(t.total_trades_buy)}</td>
        <td></td>
      </tr>
    `;

    // Inline save on change
    document.querySelectorAll('.inv-field').forEach(inp => {
      inp.addEventListener('change', async () => {
        const id = inp.closest('tr').dataset.assetId;
        const val = parseNum(inp.value);
        if (Number.isNaN(val) || val < 0) return toast('Podaj poprawną liczbę lub wyrażenie.', 'err');
        try {
          await api(`/api/investments/assets/${id}`, { method: 'PUT', body: { [inp.dataset.field]: val } });
          flashSaved(inp);
          toast('Zapisano zmianę.');
          await reload();
        } catch (err) { toast(err.message, 'err'); }
      });
    });

    document.querySelectorAll('.edit-asset-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const asset = data.investments.assets.find(a => Number(a.id) === Number(btn.dataset.id));
        if (asset) openAssetModal(asset);
      });
    });

    document.querySelectorAll('.add-on-other-acc-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const asset = data.investments.assets.find(a => Number(a.id) === Number(btn.dataset.id));
        if (!asset) return;
        const used = new Set(
          (data.investments.allAssets || [])
            .filter(x => x.name.trim().toLowerCase() === asset.name.trim().toLowerCase())
            .map(x => x.account_wrapper || 'standard')
        );
        const freeWrapper = ['standard', 'ike', 'ikze', 'oki'].find(w => !used.has(w)) || 'oki';
        openAssetModal(null, { prefillName: asset.name, prefillColor: asset.color, prefillWrapper: freeWrapper });
      });
    });

    // Multi-account combined asset class summary card
    const clsCard = $('invClassSummaryCard');
    const clsBody = $('invClassSummaryBody');
    if (clsCard && clsBody) {
      const showSummary = invWrapperFilter === 'all' && inv.hasMultiAccountClasses && (inv.assetClassSummary || []).length > 0;
      clsCard.classList.toggle('hidden', !showSummary);
      if (showSummary) {
        clsBody.innerHTML = inv.assetClassSummary.map(g => `
          <tr>
            <td>${pillHtml(g.name, g.color)}</td>
            <td>
              <div class="row-flex" style="gap:4px;">
                ${g.accounts.map(w => `<span class="wrapper-badge ${w}">${wrapperLabel(w)}</span>`).join('')}
              </div>
            </td>
            <td class="num muted">${fmtPln(g.contributed_total)}</td>
            <td class="num font-bold">${fmtPln(g.current_value)}</td>
            <td class="num">${fmtPct(g.current_weight_pct)}</td>
            <td class="num">${fmtPct(g.target_weight)}</td>
          </tr>
        `).join('');
      }
    }

    document.querySelectorAll('.toggle-asset-group-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.key;
        if (expandedAssetGroups.has(k)) expandedAssetGroups.delete(k);
        else expandedAssetGroups.add(k);
        renderInvestments();
      });
    });

    document.querySelectorAll('.del-asset-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('Usunąć tę klasę aktywów?')) return;
        await api(`/api/investments/assets/${btn.dataset.id}`, { method: 'DELETE' });
        await reload();
      });
    });

    document.querySelectorAll('.quick-buy-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        openInvTxModal({ assetId: Number(btn.dataset.id), type: 'buy', amount: btn.dataset.amt || '' });
      });
    });

    // Transaction log (collapsible clean table with empty-state CTA)
    const txLabels = { buy: 'Kupno', sell: 'Sprzedaż', dividend: 'Dywidenda', interest: 'Odsetki' };
    const allTx = inv.transactions || [];
    $('invTxCountBadge').textContent = allTx.length;
    const txToggleBtn = $('toggleAllInvTxBtn');
    txToggleBtn.classList.toggle('hidden', allTx.length <= 8);
    txToggleBtn.textContent = showAllInvTx ? 'Pokaż mniej' : `Pokaż wszystkie (${allTx.length})`;
    const hasTx = allTx.length > 0;
    $('invTxTableWrap').classList.toggle('hidden', !hasTx);
    $('invTxEmptyCta').classList.toggle('hidden', hasTx);

    if (hasTx) {
      const visibleTx = showAllInvTx ? allTx : allTx.slice(0, 8);
      $('invTxBody').innerHTML = visibleTx.map(tx => `
        <tr>
          <td class="muted">${esc(fmtDatePl(tx.date))}</td>
          <td><strong>${esc(tx.asset_name)}</strong></td>
          <td><span class="tag ${tx.tx_type === 'sell' ? 'tag-bad' : 'tag-ok'}">${txLabels[tx.tx_type] || tx.tx_type}</span></td>
          <td class="muted">${wrapperLabel(tx.wrapper)}</td>
          <td class="num font-bold">${fmtPln(tx.amount)}</td>
          <td class="muted">${esc(tx.note || '—')}</td>
          <td class="num"><button type="button" class="btn btn-danger-ghost del-invtx-btn" data-id="${tx.id}" title="Usuń operację" aria-label="Usuń operację">×</button></td>
        </tr>
      `).join('');

      document.querySelectorAll('.del-invtx-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          if (!confirm('Czy na pewno usunąć tę operację z dziennika?')) return;
          await api(`/api/investments/transactions/${btn.dataset.id}`, { method: 'DELETE' });
          toast('Usunięto operację z dziennika.');
          await reload();
        });
      });
    }

    // Snapshots table
    const snaps = [...inv.snapshots].reverse();
    $('invSnapCountBadge').textContent = snaps.length;
    const fmtSnapMonth = (ym) => {
      if (!/^\d{4}-\d{2}$/.test(ym || '')) return ym;
      const [y, mo] = ym.split('-');
      return `${SHORT_MONTHS_PL[Number(mo) - 1] || mo} ${y}`;
    };
    $('snapTableBody').innerHTML = snaps.length ? snaps.map(sn => `
      <tr>
        <td><strong>${esc(fmtSnapMonth(sn.month))}</strong></td>
        <td class="num">${fmtPln(sn.total_value)}</td>
        <td class="num muted">${fmtPln(sn.total_contributed)}</td>
        <td class="num ${valClass(sn.month_profit)}">${fmtSignPln(sn.month_profit)}</td>
        <td class="num"><button type="button" class="btn btn-danger-ghost del-snap-btn" data-id="${sn.id}" data-label="${esc(fmtSnapMonth(sn.month))}" title="Usuń snapshot za ${esc(fmtSnapMonth(sn.month))}" aria-label="Usuń snapshot za ${esc(fmtSnapMonth(sn.month))}">Usuń</button></td>
      </tr>
    `).join('') : `<tr><td colspan="5" class="center muted" style="padding:20px;">Brak zapisanych snapshotów. Kliknij <strong>„Zapisz stan miesiąca”</strong> powyżej, aby rozpocząć historię portfela.</td></tr>`;

    document.querySelectorAll('.del-snap-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm(`Usunąć zapisany snapshot za ${btn.dataset.label}?`)) return;
        await api(`/api/investments/snapshots/${btn.dataset.id}`, { method: 'DELETE' });
        toast(`Usunięto snapshot za ${btn.dataset.label}.`);
        await reload();
      });
    });

    renderInvChart(inv.snapshots);
  }

  function renderInvChart(allSnaps) {
    const box = $('invChartBox');
    document.querySelectorAll('#invChartRangeSeg button').forEach(b => b.classList.toggle('active', b.dataset.val === invChartRange));
    let snaps = Array.isArray(allSnaps) ? [...allSnaps] : [];
    if (snaps.length >= 2 && invChartRange !== 'all') {
      if (invChartRange === '3m') snaps = snaps.slice(-3);
      else if (invChartRange === '6m') snaps = snaps.slice(-6);
      else if (invChartRange === '1y') snaps = snaps.slice(-12);
      else if (invChartRange === 'ytd') {
        const y = snaps[snaps.length - 1].month.slice(0, 4);
        const ytd = snaps.filter(s => s.month.startsWith(y));
        if (ytd.length >= 2) snaps = ytd;
      }
    }
    if (!snaps || snaps.length < 2) {
      box.innerHTML = '<div class="empty-state">Dodaj co najmniej 2 miesięczne snapshoty dla wybranego zakresu, aby zobaczyć wykres wzrostu portfela.</div>';
      return;
    }
    const W = 760, H = 230, padL = 56, padR = 18, padT = 16, padB = 34;
    const allVals = snaps.flatMap(s => [s.total_value, s.total_contributed, s.real_value ?? s.total_value]);
    const minV = Math.max(0, Math.min(...allVals) * 0.94);
    const maxV = Math.max(...allVals) * 1.04 || 100;
    const xAt = i => padL + (i / (snaps.length - 1)) * (W - padL - padR);
    const yAt = v => padT + (1 - (v - minV) / (maxV - minV || 1)) * (H - padT - padB);
    const fmtAxis = v => v >= 1000 ? `${(v / 1000).toFixed(1).replace('.', ',')} tys.` : `${Math.round(v)} zł`;
    const fmtX = ym => {
      if (!/^\d{4}-\d{2}$/.test(ym || '')) return ym;
      const [y, mo] = ym.split('-');
      return `${SHORT_MONTHS_PL[Number(mo) - 1] || mo} ${y.slice(2)}`;
    };

    const valPts = snaps.map((s, i) => `${xAt(i).toFixed(1)},${yAt(s.total_value).toFixed(1)}`).join(' ');
    const realPts = snaps.map((s, i) => `${xAt(i).toFixed(1)},${yAt(s.real_value ?? s.total_value).toFixed(1)}`).join(' ');
    const conPts = snaps.map((s, i) => `${xAt(i).toFixed(1)},${yAt(s.total_contributed).toFixed(1)}`).join(' ');
    const baseLineY = H - padB;
    const areaPts = `${xAt(0).toFixed(1)},${baseLineY.toFixed(1)} ${valPts} ${xAt(snaps.length - 1).toFixed(1)},${baseLineY.toFixed(1)}`;

    const gridLines = [0, 0.25, 0.5, 0.75, 1].map(t => {
      const y = padT + t * (H - padT - padB);
      const val = maxV - t * (maxV - minV);
      const stroke = t === 1 ? 'var(--border)' : 'var(--border-subtle)';
      const dash = t === 1 ? '' : 'stroke-dasharray="2,3"';
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="${stroke}" stroke-width="0.7" ${dash}/>
              <text x="${padL - 8}" y="${(y + 3).toFixed(1)}" text-anchor="end" fill="var(--text-muted)" font-size="9.5">${fmtAxis(val)}</text>`;
    }).join('');

    const step = snaps.length > 10 ? Math.ceil(snaps.length / 8) : 1;
    const labels = snaps.map((s, i) => {
      if (i !== 0 && i !== snaps.length - 1 && i % step !== 0) return '';
      return `<text x="${xAt(i).toFixed(1)}" y="${H - 11}" text-anchor="middle" fill="var(--text-muted)" font-size="9.5">${esc(fmtX(s.month))}</text>`;
    }).join('');

    const dots = snaps.map((s, i) =>
      `<circle cx="${xAt(i).toFixed(1)}" cy="${yAt(s.total_value).toFixed(1)}" r="2.6" fill="var(--chart-1)" stroke="var(--surface)" stroke-width="1"><title>${esc(fmtX(s.month))}: nom. ${fmtPln(s.total_value)} · realna ${fmtPln(s.real_value ?? s.total_value)} · wkład ${fmtPln(s.total_contributed)}</title></circle>`
    ).join('');

    box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Wykres wartości portfela względem wkładu własnego i inflacji">
      ${gridLines}
      <polygon points="${areaPts}" fill="var(--chart-1)" fill-opacity="0.06"/>
      <polyline points="${conPts}" fill="none" stroke="var(--text-muted)" stroke-width="1.3" stroke-dasharray="4,3"/>
      <polyline points="${realPts}" fill="none" stroke="var(--success)" stroke-width="1.4" stroke-dasharray="2,2"/>
      <polyline points="${valPts}" fill="none" stroke="var(--chart-1)" stroke-width="1.8"/>
      ${dots}
      ${labels}
    </svg>`;

    const infList = $('inflationList');
    if (infList) {
      const rows = (data.investments.inflationMonthly || []);
      if ($('infBulkStartMonth') && !$('infBulkStartMonth').value) {
        const latestYm = rows[0] ? rows[0].month : currentCalendarMonth();
        $('infBulkStartMonth').value = rows[0] ? shiftMonthKey(latestYm, 1) : latestYm;
      }
      if ($('infMonth') && !$('infMonth').value) {
        $('infMonth').value = rows[0] ? shiftMonthKey(rows[0].month, 1) : currentCalendarMonth();
      }
      infList.innerHTML = rows.length
        ? rows.map(r => `<span class="tag tag-muted">${esc(r.month)}: ${Number(r.cpi_yoy_pct).toFixed(1).replace('.', ',')}%${r.note ? ` (${esc(r.note)})` : ''} <button type="button" class="btn-link-xs del-inf-btn" data-month="${esc(r.month)}" style="margin-left:4px;color:var(--danger);">×</button></span>`).join('')
        : '<span class="muted" style="font-size:12px;">Brak własnych odczytów — używana jest domyślna stopa CPI z paska powyżej.</span>';
      infList.querySelectorAll('.del-inf-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          await api(`/api/inflation/${encodeURIComponent(btn.dataset.month)}`, { method: 'DELETE' });
          toast('Usunięto odczyt inflacji.');
          await reload();
        });
      });
    }
  }

  // --- RENDER TAB 4: PRZYCHODY ---
  function renderPrzychody() {
    const incIso = getDatePlInput('incDate');
    if (!incIso || !incIso.startsWith(activeMonth)) {
      setDatePlInput('incDate', defaultDateForMonth(activeMonth));
    }
    const incs = data.incomes;
    $('incEmpty').classList.toggle('hidden', incs.length > 0);
    $('incTotalCell').textContent = fmtPln(data.summary.incomeTotal);
    $('incTableBody').innerHTML = incs.map(i => `
      <tr>
        <td class="muted" style="width:120px;">${esc(fmtDatePl(i.date))}</td>
        <td><strong>${esc(i.source)}</strong></td>
        <td class="num font-bold text-success">${fmtPln(i.amount)}</td>
        <td class="num"><button type="button" class="btn btn-danger-ghost del-inc-btn" data-id="${i.id}">🗑</button></td>
      </tr>
    `).join('');

    document.querySelectorAll('.del-inc-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const inc = data.incomes.find(i => Number(i.id) === Number(btn.dataset.id));
        await api(`/api/incomes/${btn.dataset.id}`, { method: 'DELETE' });
        toast(
          inc ? `Usunięto przychód: ${inc.source}` : 'Usunięto przychód.',
          'warn',
          inc ? async () => {
            await api('/api/incomes', {
              method: 'POST',
              body: { month: inc.month, date: inc.date, source: inc.source, amount: inc.amount }
            });
            toast('Przywrócono przychód.');
            await reload();
          } : null
        );
        await reload();
      });
    });
  }

  // --- RENDER TAB 5: STAN KONTA (Finansowa Forteca) ---
  function renderKonto() {
    const accs = data.accounts;
    const f = data.fortress;
    const totalInterestNet = accs.filter(a => !a.is_liability).reduce((s, a) => s + a.annual_interest_net, 0);

    $('fortNetWorth').textContent = fmtPln(f.netWorth);
    $('fortNetWorth').style.color = f.netWorth >= 0 ? 'var(--text)' : 'var(--danger)';
    $('fortAssetsSub').textContent = `Aktywa: ${fmtPln(f.totalAssets)} · Długi: ${fmtPln(f.totalLiabilities)}`;

    const cushPct = Math.min(100, Math.max(0, (f.cushionMonths / f.cushionTargetMonths) * 100));
    $('fortCushionMonths').textContent = `${f.cushionMonths.toFixed(1).replace('.', ',')} / ${f.cushionTargetMonths} mies.`;
    $('fortCushionBar').style.width = `${cushPct}%`;
    $('fortCushionBar').style.background = cushPct >= 100 ? 'var(--success)' : cushPct >= 50 ? 'var(--warning)' : 'var(--danger)';
    $('fortCushionSub').textContent = `Poduszka: ${fmtPln(f.cushionBalance)} · śr. koszty: ${fmtPln(f.avgMonthlyCoreExpenses)}`;

    $('fortInterestNet').textContent = fmtPln(totalInterestNet);
    $('fortInterestSub').textContent = `~${fmtPln(totalInterestNet / 12)} / mies.`;

    if (f.expiringPromos && f.expiringPromos.length) {
      $('fortPromoStatus').textContent = `${f.expiringPromos.length} do sprawdzenia`;
      $('fortPromoStatus').style.color = 'var(--warning)';
      $('fortPromoSub').textContent = f.expiringPromos.map(p => `${p.name} (${fmtDatePl(p.promo_end_date)})`).join(', ');
    } else {
      $('fortPromoStatus').textContent = 'Brak alertów';
      $('fortPromoStatus').style.color = 'var(--success)';
      $('fortPromoSub').textContent = 'wszystkie promocje aktualne';
    }

    $('accountsGrid').innerHTML = accs.map(a => `
      <div class="card card-pad space-y" data-acc-id="${a.id}" style="${a.is_liability ? 'border-color:var(--danger);' : ''}">
        <div class="row-flex" style="justify-content:space-between;align-items:flex-start;gap:8px;">
          <div>
            <div class="row-flex" style="gap:6px;">
              <span class="pill-dot" style="background:${a.is_liability ? 'var(--danger)' : (a.color || '#3b82f6')};"></span>
              <strong style="font-size:13.5px;">${esc(a.name)}</strong>
              ${a.is_liability ? '<span class="tag tag-bad">Dług</span>' : ''}
            </div>
            <div style="font-size:19px;font-weight:700;margin-top:4px;" class="num ${a.is_liability ? 'text-danger' : ''}">${a.is_liability ? '−' : ''}${fmtPln(a.balance)}</div>
          </div>
          <button type="button" class="btn btn-danger-ghost del-acc-btn" data-id="${a.id}" style="padding:2px 5px;" title="Usuń">×</button>
        </div>
        <div class="grid grid-2" style="gap:8px;">
          <div>
            <label class="field-label">Edytuj saldo (zł)</label>
            <input type="text" class="acc-field" data-field="balance" value="${a.balance.toFixed(2).replace('.', ',')}" />
          </div>
          <div>
            <label class="field-label">Oproc. % / rok</label>
            <input type="text" class="acc-field" data-field="annual_rate" value="${a.annual_rate.toFixed(2).replace('.', ',')}" />
          </div>
        </div>
        ${!a.is_liability ? `
        <div>
          <label class="field-label">Koniec promocji (opcjonalnie)</label>
          <input type="text" inputmode="numeric" maxlength="10" placeholder="dd/mm/rrrr" class="acc-date-field" data-field="promo_end_date" value="${esc(fmtDatePl(a.promo_end_date || ''))}" style="min-height:30px;padding:3px 6px;font-size:12px;font-variant-numeric:tabular-nums;" />
        </div>` : ''}
        <div class="muted" style="font-size:11.5px;">
          ${a.is_liability ? 'Zobowiązanie odejmowane od Wartości Netto' : (a.annual_rate > 0 ? `Odsetki netto: <strong>${fmtPln(a.annual_interest_net)}/rok</strong>` : esc(a.note || 'Konto nieoprocentowane'))}
        </div>
      </div>
    `).join('');

    document.querySelectorAll('.acc-field').forEach(inp => {
      inp.addEventListener('change', async () => {
        const id = inp.closest('[data-acc-id]').dataset.accId;
        const val = parseNum(inp.value);
        if (Number.isNaN(val) || val < 0) return toast('Podaj poprawną kwotę/procent.', 'err');
        await api(`/api/accounts/${id}`, { method: 'PUT', body: { [inp.dataset.field]: val } });
        flashSaved(inp);
        await reload();
      });
    });
    document.querySelectorAll('.acc-date-field').forEach(inp => {
      inp.addEventListener('change', async () => {
        const id = inp.closest('[data-acc-id]').dataset.accId;
        const raw = inp.value.trim();
        let iso = '';
        if (raw) {
          iso = parseDatePl(raw);
          if (!iso) return toast('Wpisz poprawną datę w formacie dd/mm/rrrr lub zostaw pole puste.', 'err');
          inp.value = fmtDatePl(iso);
        }
        await api(`/api/accounts/${id}`, { method: 'PUT', body: { promo_end_date: iso } });
        toast(iso ? `Zapisano datę końca promocji: ${fmtDatePl(iso)}.` : 'Wyczyszczono datę końca promocji.');
        await reload();
      });
    });
    document.querySelectorAll('.del-acc-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('Usunąć tę pozycję?')) return;
        await api(`/api/accounts/${btn.dataset.id}`, { method: 'DELETE' });
        await reload();
      });
    });

    const assetAccs = accs.filter(a => !a.is_liability);
    const totalAccs = assetAccs.reduce((s, a) => s + a.balance, 0);
    const portfolioVal = data.investments.totals.current_value;
    const grandTotal = totalAccs + portfolioVal;

    $('accountsInterestSummary').textContent = `Szacowane odsetki z lokat / kont oszczędnościowych (netto -19%): ${fmtPln(totalInterestNet)} / rok`;
    $('netWorthTotal').textContent = fmtPln(grandTotal);

    const segments = [
      ...assetAccs.map(a => ({ name: a.name, val: Math.max(0, a.balance), color: a.color || '#38bdf8' })),
      { name: 'Portfel inwestycyjny', val: Math.max(0, portfolioVal), color: '#1e3a5f' }
    ];
    const barDenom = segments.reduce((s, x) => s + x.val, 0) || 1;
    $('netWorthBar').innerHTML = segments.map(s => `<div style="width:${(s.val / barDenom) * 100}%;background:${s.color};" title="${esc(s.name)}: ${fmtPln(s.val)}"></div>`).join('');
    $('netWorthLegend').innerHTML = segments.map(s =>
      `<span class="legend-item"><span class="pill-dot" style="background:${s.color};"></span><span class="muted">${esc(s.name)}:</span><strong>${fmtPct((s.val / barDenom) * 100)}</strong></span>`
    ).join('');

    $('recExpected').textContent = fmtPln(data.summary.expectedRorBalance);
    updateReconcile();
    renderFboFeed();
  }

  function renderFboFeed() {
    const feed = data.fboFeed || { items: [], updatedAt: null };
    const updEl = $('fboLastUpdated');
    const listEl = $('fboFeedList');
    if (!updEl || !listEl) return;

    if (feed.updatedAt) {
      const dt = new Date(feed.updatedAt);
      updEl.textContent = `Odświeżono: ${dt.toLocaleString('pl-PL', { dateStyle: 'short', timeStyle: 'short' })}`;
    } else {
      updEl.textContent = 'Nie odświeżano';
    }

    if (!feed.items || !feed.items.length) {
      listEl.innerHTML = `<div class="empty-state" style="padding:16px;">Kliknij <strong>„Odśwież wpisy z marciniwuc.com”</strong>, aby pobrać najnowsze artykuły i rankingi.</div>`;
      return;
    }

    listEl.innerHTML = feed.items.map(it => `
      <a class="fbo-item" href="${esc(it.link)}" target="_blank" rel="noopener noreferrer">
        <div class="fbo-item-top">
          <span class="fbo-item-title">${esc(it.title)}</span>
          <span class="fbo-item-meta">${esc(/^\d{4}-\d{2}-\d{2}/.test(it.date || '') ? fmtDatePl(it.date) : (it.date || ''))}${it.category ? ` · ${esc(it.category)}` : ''}</span>
        </div>
        ${it.summary ? `<div class="fbo-item-desc">${esc(it.summary)}</div>` : ''}
      </a>
    `).join('');
  }

  // --- INTUITIVE MODALS: ASSET, INV TX, ACCOUNT ---
  const WRAPPER_DESCRIPTIONS = {
    standard: 'Konto zwykłe: od zysków naliczany jest podatek Belki (19%). Możesz mieć to samo aktywo osobno na IKE, IKZE lub OKI.',
    ike: 'IKE: 0% podatku Belki przy sprzedaży/rebalancingu (limit roczny). Nie zmienia istniejących transakcji sprzed zmiany.',
    ikze: 'IKZE: ulga w PIT przy wpłacie + 0% podatku Belki przy rebalancingu (limit roczny).',
    oki: 'OKI (Osobiste Konto Inwestycyjne — przyszłe/planowane): zwolnienie z podatku Belki do planowanego progu 100 000 zł.'
  };

  function updateAssetWrapperDesc() {
    const el = $('assetWrapperDesc');
    if (el) el.textContent = WRAPPER_DESCRIPTIONS[assetModalWrapper] || '';
  }

  function updateAssetExistingAccountsHint() {
    const el = $('assetExistingAccountsHint');
    if (!el || !data) return;
    const name = $('assetName').value.trim().toLowerCase();
    if (!name) { el.classList.add('hidden'); el.textContent = ''; return; }
    const existing = (data.investments.allAssets || []).filter(
      a => a.name.trim().toLowerCase() === name && Number(a.id) !== Number(editingAssetId)
    );
    if (!existing.length) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.textContent = `To aktywo jest już na: ${existing.map(a => wrapperLabel(a.account_wrapper || 'standard')).join(', ')}.`;
    el.classList.remove('hidden');
  }

  function updateAssetWeightHint() {
    const all = (data.investments.allAssets || data.investments.assets || []).filter(a => Number(a.id) !== Number(editingAssetId));
    const curSum = all.reduce((s, a) => s + Number(a.target_weight || 0), 0);
    const added = parseNum($('assetWeight').value) || 0;
    const total = Math.round((curSum + added) * 10) / 10;
    const rem = Math.round((100 - total) * 10) / 10;
    const hint = $('assetWeightHint');
    if (rem === 0) hint.textContent = `Suma pozostałych wag: ${fmtPct(curSum)}. Po zapisie: idealnie 100,0%.`;
    else if (rem > 0) hint.textContent = `Suma pozostałych wag: ${fmtPct(curSum)}. Po zapisie: ${fmtPct(total)} (zostanie ${fmtPct(rem)} do rozdzielenia).`;
    else hint.textContent = `Uwaga: suma wag przekroczy 100% (wyniesie ${fmtPct(total)}). Możesz potem skorygować wagi innych klas w tabeli.`;
  }

  function openAssetModal(editAsset = null, opts = {}) {
    editingAssetId = editAsset ? editAsset.id : null;
    $('assetModalTitle').textContent = editAsset ? `Edytuj klasę: ${editAsset.name}` : 'Nowa klasa aktywów';
    $('assetSaveBtn').textContent = editAsset ? 'Zapisz zmiany' : 'Dodaj klasę aktywów';

    assetModalWrapper = editAsset
      ? (editAsset.account_wrapper || 'standard')
      : (opts.prefillWrapper || (invWrapperFilter !== 'all' ? invWrapperFilter : 'standard'));
    assetModalColor = editAsset ? (editAsset.color || '#1e3a5f') : (opts.prefillColor || '#1e3a5f');
    $('assetName').value = editAsset ? editAsset.name : (opts.prefillName || '');
    const all = data.investments.allAssets || [];
    const curSum = all.reduce((s, a) => s + Number(a.target_weight || 0), 0);
    const sug = Math.max(0, Math.round((100 - curSum) * 10) / 10);
    $('assetWeight').value = editAsset ? String(editAsset.target_weight).replace('.', ',') : (sug > 0 ? String(sug).replace('.', ',') : (opts.prefillName ? '0' : '10'));
    $('assetContrib').value = editAsset ? String(editAsset.contributed_total).replace('.', ',') : '0';
    $('assetValue').value = editAsset ? String(editAsset.current_value).replace('.', ',') : '';
    if ($('assetKind')) {
      $('assetKind').value = editAsset ? (editAsset.asset_kind || 'equity_pl') : 'equity_pl';
      if ($('assetPlShare')) $('assetPlShare').value = editAsset ? String(editAsset.pl_share_pct ?? 100) : '100';
      if ($('assetPlShareWrap')) $('assetPlShareWrap').classList.toggle('hidden', $('assetKind').value !== 'etf_pl');
    }
    if ($('assetHorizon')) {
      $('assetHorizon').value = editAsset ? (editAsset.horizon || 'medium_5_10') : (assetModalWrapper === 'ike' || assetModalWrapper === 'ikze' ? 'long_retire' : 'medium_5_10');
    }
    document.querySelectorAll('#assetWrapperSeg button').forEach(b => b.classList.toggle('active', b.dataset.val === assetModalWrapper));
    document.querySelectorAll('#assetColors .color-swatch').forEach(b => b.classList.toggle('active', b.dataset.color === assetModalColor));
    updateAssetWrapperDesc();
    updateAssetExistingAccountsHint();
    updateAssetWeightHint();
    $('assetModal').classList.remove('hidden');
    $('assetName').focus();
  }

  function updateTxModalEffect() {
    const all = data.investments.allAssets || [];
    const asset = all.find(a => Number(a.id) === Number($('txModalAsset').value));
    const res = evaluateMathExpr($('txModalAmount').value);
    const prev = $('txModalExprPreview');
    const eff = $('txModalEffectHint');

    if (!$('txModalAmount').value.trim()) {
      prev.textContent = ''; prev.classList.remove('err');
    } else if (res.error) {
      prev.textContent = res.error; prev.classList.add('err');
    } else if (res.isExpr) {
      prev.textContent = `= ${fmtPln(res.value)}`; prev.classList.remove('err');
    } else {
      prev.textContent = ''; prev.classList.remove('err');
    }

    if (!asset) {
      eff.textContent = 'Najpierw dodaj klasę aktywów przyciskiem „+ Nowa klasa”.';
      return;
    }
    const amt = !res.error ? res.value : 0;
    const wLabel = wrapperLabel(asset.account_wrapper);
    const limitNote = (txModalType === 'buy' && (asset.account_wrapper === 'ike' || asset.account_wrapper === 'ikze'))
      ? ` oraz doliczy do rocznego limitu ${wLabel}`
      : (txModalType === 'buy' && asset.account_wrapper === 'oki')
        ? ' (konto przyszłe OKI — liczone względem progu 100 000 zł)'
        : '';
    if (txModalType === 'buy') eff.textContent = `Kupno ${fmtPln(amt)} w „${asset.name}” zwiększy wkład od początku, wkład kwartalny i wartość bieżącą${limitNote}.`;
    else if (txModalType === 'sell') eff.textContent = `Sprzedaż ${fmtPln(amt)} z „${asset.name}” zmniejszy wartość bieżącą i proporcjonalnie wkład.`;
    else if (txModalType === 'dividend') eff.textContent = `Dywidenda ${fmtPln(amt)} zwiększy wartość bieżącą „${asset.name}” bez powiększania Twojego wkładu.`;
    else eff.textContent = `Odsetki ${fmtPln(amt)} zwiększą wartość bieżącą „${asset.name}” bez powiększania Twojego wkładu.`;
  }

  function openInvTxModal({ assetId = null, type = 'buy', amount = '' } = {}) {
    const all = data.investments.allAssets || [];
    txModalType = type;
    document.querySelectorAll('#txModalTypeSeg button').forEach(b => b.classList.toggle('active', b.dataset.val === txModalType));
    $('txModalAsset').innerHTML = all.length
      ? all.map(a => `<option value="${a.id}">${esc(a.name)} (${wrapperLabel(a.account_wrapper)})</option>`).join('')
      : `<option value="">— brak klas aktywów —</option>`;
    if (assetId && all.some(a => Number(a.id) === Number(assetId))) {
      $('txModalAsset').value = String(assetId);
    }
    $('txModalAmount').value = amount ? String(amount).replace('.', ',') : '';
    if (!getDatePlInput('txModalDate')) setDatePlInput('txModalDate', new Date().toISOString().slice(0, 10));
    $('txModalNote').value = '';
    $('txModalSaveBtn').disabled = all.length === 0;
    updateTxModalEffect();
    $('invTxModal').classList.remove('hidden');
    $('txModalAmount').focus();
  }

  function openAccountModal(defaultType = 'savings') {
    $('accModalType').value = defaultType;
    $('accountModalTitle').textContent = defaultType === 'liability' ? 'Dodaj zobowiązanie (kredyt / rata)' : 'Dodaj konto lub lokatę';
    $('accModalPromoWrap').classList.toggle('hidden', defaultType === 'liability');
    $('accModalName').value = '';
    $('accModalBalance').value = '0';
    $('accModalRate').value = '0';
    setDatePlInput('accModalPromo', '');
    $('accountModal').classList.remove('hidden');
    $('accModalName').focus();
  }

  function updateReconcile() {
    const val = parseNum($('recActual').value);
    const out = $('recResult');
    if (Number.isNaN(val)) {
      out.textContent = 'Wpisz saldo z banku';
      out.style.color = 'var(--text-muted)';
      return;
    }
    const diff = val - data.summary.expectedRorBalance;
    if (Math.abs(diff) < 0.01) {
      out.textContent = '0,00 zł — wszystko się zgadza!';
      out.style.color = 'var(--success)';
    } else {
      out.textContent = `Różnica: ${diff > 0 ? '+' : ''}${fmtPln(diff)} (${diff < 0 ? 'brakuje wydatku' : 'brakuje przychodu'})`;
      out.style.color = 'var(--warning)';
    }
  }

  function renderAll() {
    renderHeader();
    renderWydatki();
    renderBudzet();
    renderInwestycje();
    renderPrzychody();
    renderKonto();
    renderStrategia();
  }

  function renderStrategia() {
    const st = data.strategy;
    if (!st) return;
    if ($('stratManifest') && document.activeElement !== $('stratManifest')) $('stratManifest').value = st.manifest || '';
    const invS = data.investments.settings;
    if ($('stratFwnPct')) $('stratFwnPct').value = String(invS.strategy_horizon_fwn_pct ?? 15).replace('.', ',');
    if ($('stratMedPct')) $('stratMedPct').value = String(invS.strategy_horizon_med_pct ?? 35).replace('.', ',');
    if ($('stratLongPct')) $('stratLongPct').value = String(invS.strategy_horizon_long_pct ?? 50).replace('.', ',');
    if ($('stratTaxPriority')) $('stratTaxPriority').value = st.taxPriority || 'oki_ike_ikze';

    if ($('stratNarrativeBox')) {
      $('stratNarrativeBox').innerHTML = st.narrativeLines.map(line => `<div>• ${esc(line)}</div>`).join('');
    }
    if ($('stratComparisonBody')) {
      $('stratComparisonBody').innerHTML = st.comparison.map(c => {
        const cls = c.diffPct < -2 ? 'text-warning' : c.diffPct > 2 ? 'text-primary' : 'text-success';
        return `
          <tr>
            <td><strong>${esc(c.label)}</strong><div class="muted" style="font-size:11.5px;">${esc(c.hint)}</div></td>
            <td class="num font-bold">${fmtPln(c.value)}</td>
            <td class="num">${fmtPct(c.pct)}</td>
            <td class="num muted">${fmtPct(c.targetPct)}</td>
            <td class="num font-bold ${cls}">${c.diffPct > 0 ? '+' : ''}${fmtPct(c.diffPct)}</td>
          </tr>
        `;
      }).join('');
    }
  }

  // --- SPLIT RECEIPT MODAL ---
  function openSplitFromNew() {
    const total = parseNum($('qaAmount').value) || 100;
    const baseDesc = $('qaDesc').value.trim() || 'Zakupy';
    const defCat1 = Number($('qaCategory').value) || data.categories[0].id;
    const defCat2 = data.categories.find(c => c.name === 'ROZRYWKA')?.id || data.categories[1].id;
    splitContext = {
      replaceExpenseId: null,
      existingGroupId: null,
      csvRowIdx: null,
      date: getDatePlInput('qaDate') || defaultDateForMonth(activeMonth),
      total,
      baseDesc,
      parts: [
        { description: `${baseDesc} (część główna)`, amount: Math.max(0, total - 25), category_id: defCat1, is_fwn: !!(catById(defCat1)?.group_type === 'fwn'), isRemainder: true },
        { description: `${baseDesc} — wydzielone`, amount: Math.min(total, 25), category_id: defCat2, is_fwn: !!(catById(defCat2)?.group_type === 'fwn'), isRemainder: false }
      ]
    };
    showSplitModal();
  }

  function openSplitFromExpense(exp) {
    const groupItems = exp.split_group_id
      ? data.expenses.filter(e => e.split_group_id === exp.split_group_id)
      : [exp];
    const total = Math.round(groupItems.reduce((s, e) => s + e.amount, 0) * 100) / 100;
    const parts = groupItems.map((e, i) => ({
      description: e.description,
      amount: e.amount,
      category_id: e.category_id,
      is_fwn: !!e.is_fwn,
      isRemainder: i === 0
    }));
    if (parts.length === 1) {
      const altCat = data.categories.find(c => c.name === 'ROZRYWKA')?.id || data.categories[0].id;
      parts.push({ description: `${exp.description} — wydzielone`, amount: 0, category_id: altCat, is_fwn: false, isRemainder: false });
    }
    splitContext = {
      replaceExpenseId: exp.split_group_id ? null : exp.id,
      existingGroupId: exp.split_group_id || null,
      csvRowIdx: null,
      date: exp.date,
      total,
      baseDesc: exp.description,
      parts
    };
    showSplitModal();
  }

  function showSplitModal() {
    $('splitTotal').value = splitContext.total.toFixed(2).replace('.', ',');
    setDatePlInput('splitDate', splitContext.date);
    $('splitBaseDesc').value = splitContext.baseDesc;
    renderSplitParts();
    $('splitModal').classList.remove('hidden');
  }

  function recalcSplitRemainder() {
    const total = parseNum($('splitTotal').value) || 0;
    const othersSum = splitContext.parts.slice(1).reduce((s, p) => s + (Number(p.amount) || 0), 0);
    if (splitContext.parts[0]) {
      splitContext.parts[0].amount = Math.round((total - othersSum) * 100) / 100;
    }
    const hint = $('splitBalanceHint');
    const rem = splitContext.parts[0] ? splitContext.parts[0].amount : 0;
    if (rem >= 0 && total > 0) {
      hint.className = 'tag tag-ok';
      hint.textContent = `Reszta w 1. części: ${fmtPln(rem)} (suma = ${fmtPln(total)})`;
    } else {
      hint.className = 'tag tag-bad';
      hint.textContent = `Przekroczono kwotę paragonu o ${fmtPln(Math.abs(rem))}!`;
    }
  }

  function renderSplitParts() {
    recalcSplitRemainder();
    $('splitRowsWrap').innerHTML = splitContext.parts.map((p, i) => `
      <div class="card card-pad" style="padding:10px;background:var(--surface-alt);" data-sp-idx="${i}">
        <div class="grid" style="grid-template-columns:1.5fr 110px 1.2fr auto auto;gap:8px;align-items:end;">
          <div>
            <label class="field-label">${i === 0 ? 'Opis (reszta paragonu)' : `Opis części ${i + 1}`}</label>
            <input type="text" class="sp-desc" value="${esc(p.description)}" />
          </div>
          <div>
            <label class="field-label">Kwota (zł)</label>
            <input type="text" inputmode="decimal" class="sp-amt" value="${Number(p.amount || 0).toFixed(2).replace('.', ',')}" ${i === 0 ? 'readonly style="opacity:0.8;"' : ''} />
          </div>
          <div>
            <label class="field-label">Kategoria</label>
            <select class="sp-cat">${buildCatOptions(p.category_id)}</select>
          </div>
          <label class="checkbox-pill"><input type="checkbox" class="sp-fwn" ${p.is_fwn ? 'checked' : ''} /><span>FWN</span></label>
          ${i === 0 ? '<div style="width:28px;"></div>' : `<button type="button" class="btn btn-danger-ghost sp-del" data-idx="${i}">✕</button>`}
        </div>
      </div>
    `).join('');

    $('splitRowsWrap').querySelectorAll('[data-sp-idx]').forEach(row => {
      const idx = Number(row.dataset.spIdx);
      row.querySelector('.sp-desc').addEventListener('input', e => { splitContext.parts[idx].description = e.target.value; });
      const amtInp = row.querySelector('.sp-amt');
      if (idx > 0) {
        amtInp.addEventListener('input', e => {
          splitContext.parts[idx].amount = parseNum(e.target.value) || 0;
          recalcSplitRemainder();
          const firstAmt = $('splitRowsWrap').querySelector('[data-sp-idx="0"] .sp-amt');
          if (firstAmt) firstAmt.value = Number(splitContext.parts[0].amount || 0).toFixed(2).replace('.', ',');
        });
      }
      row.querySelector('.sp-cat').addEventListener('change', e => {
        splitContext.parts[idx].category_id = Number(e.target.value);
        if (catById(e.target.value)?.group_type === 'fwn') {
          splitContext.parts[idx].is_fwn = true;
          row.querySelector('.sp-fwn').checked = true;
        }
      });
      row.querySelector('.sp-fwn').addEventListener('change', e => { splitContext.parts[idx].is_fwn = e.target.checked; });
      const del = row.querySelector('.sp-del');
      if (del) del.addEventListener('click', () => { splitContext.parts.splice(idx, 1); renderSplitParts(); });
    });
  }

  // --- CSV MODAL ---
  async function runCsvPreview(mapping = null) {
    try {
      const res = await api('/api/csv/preview', {
        method: 'POST',
        body: { contentBase64: csvState.contentBase64, rawText: csvState.rawText, mapping }
      });
      csvState.preview = res;
      csvState.rows = res.transactions.map(t => ({ ...t, selected: !t.isDuplicate }));
      renderCsvPreview();
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  function renderCsvPreview() {
    const p = csvState.preview;
    if (!p) return;
    $('csvPreviewSection').classList.remove('hidden');
    $('csvMetaInfo').textContent = `Wykryto: ${p.totalParsed} transakcji · Kodowanie: ${p.encoding} · Separator: "${p.separator === '\t' ? 'TAB' : p.separator}"`;

    // Populate column mapping dropdowns
    const colOpts = sel => p.headers.map((h, i) => `<option value="${i}" ${Number(sel) === i ? 'selected' : ''}>#${i}: ${esc(h || '(pusta)')}</option>`).join('');
    $('csvDateCol').innerHTML = colOpts(p.mapping.date_col);
    $('csvDescCol').innerHTML = colOpts(p.mapping.desc_cols[0] ?? 1);
    $('csvAmountCol').innerHTML = colOpts(p.mapping.amount_col >= 0 ? p.mapping.amount_col : 2);
    $('csvEncodingSel').value = p.encoding;
    $('csvSepSel').value = p.separator;

    const showInc = $('csvIncludeIncomes').checked;
    const visible = csvState.rows.map((r, i) => ({ r, i })).filter(x => showInc || x.r.kind === 'expense');

    $('csvPreviewBody').innerHTML = visible.map(({ r, i }) => `
      <tr style="${r.isDuplicate ? 'opacity:0.72;' : ''}">
        <td class="center"><input type="checkbox" class="csv-cb" data-idx="${i}" ${r.selected ? 'checked' : ''} style="width:auto;" /></td>
        <td>
          <strong>${esc(r.description)}</strong><br/>
          <span class="muted" style="font-size:11.5px;">${esc(fmtDatePl(r.date))}${r.matched_keyword ? ` · reguła: „${esc(r.matched_keyword)}”` : ''}</span>
        </td>
        <td>
          ${r.kind === 'income'
            ? '<span class="tag tag-ok">PRZYCHÓD</span>'
            : `<select class="csv-cat" data-idx="${i}" style="max-width:190px;padding:4px 6px;font-size:12px;">${buildCatOptions(r.category_id)}</select>
               <label style="font-size:11px;margin-left:4px;cursor:pointer;"><input type="checkbox" class="csv-fwn" data-idx="${i}" ${r.is_fwn ? 'checked' : ''} style="width:auto;" /> FWN</label>`}
        </td>
        <td class="center">${r.isDuplicate ? '<span class="tag tag-fwn">Duplikat</span>' : '<span class="tag tag-ok">Nowa</span>'}</td>
        <td class="num font-bold ${r.kind === 'income' ? 'text-success' : ''}">${r.kind === 'income' ? '+' : ''}${fmtPln(r.amount)}</td>
        <td class="num">
          ${r.kind === 'expense' ? `<button type="button" class="btn btn-sm csv-rule-btn" data-idx="${i}" title="Zapamiętaj regułę dla tego sklepu">+ Reguła</button>` : ''}
        </td>
      </tr>
    `).join('');

    $('csvPreviewBody').querySelectorAll('.csv-cb').forEach(cb => {
      cb.addEventListener('change', () => {
        csvState.rows[Number(cb.dataset.idx)].selected = cb.checked;
        updateCsvSummary();
      });
    });
    $('csvPreviewBody').querySelectorAll('.csv-cat').forEach(sel => {
      sel.addEventListener('change', () => {
        const idx = Number(sel.dataset.idx);
        csvState.rows[idx].category_id = Number(sel.value);
        if (catById(sel.value)?.group_type === 'fwn') {
          csvState.rows[idx].is_fwn = true;
          renderCsvPreview();
        }
      });
    });
    $('csvPreviewBody').querySelectorAll('.csv-fwn').forEach(cb => {
      cb.addEventListener('change', () => { csvState.rows[Number(cb.dataset.idx)].is_fwn = cb.checked; });
    });
    $('csvPreviewBody').querySelectorAll('.csv-rule-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const row = csvState.rows[Number(btn.dataset.idx)];
        const suggested = row.description.split(/[\s·,/]+/)[0].toLowerCase();
        const kw = prompt('Podaj słowo kluczowe do zapamiętania:', suggested);
        if (!kw) return;
        try {
          await api('/api/rules', { method: 'POST', body: { keyword: kw, category_id: row.category_id, is_fwn: row.is_fwn } });
          toast(`Zapisano regułę: „${kw}”.`);
          await reload();
          await runCsvPreview(csvState.preview.mapping);
        } catch (err) { toast(err.message, 'err'); }
      });
    });

    updateCsvSummary();
  }

  function updateCsvSummary() {
    const showInc = $('csvIncludeIncomes').checked;
    const sel = csvState.rows.filter(r => r.selected && (showInc || r.kind === 'expense'));
    const expSum = sel.filter(r => r.kind === 'expense').reduce((s, r) => s + r.amount, 0);
    const incSum = sel.filter(r => r.kind === 'income').reduce((s, r) => s + r.amount, 0);
    $('csvSummaryText').textContent = `Zaznaczono: ${sel.length} · Wydatki: ${fmtPln(expSum)}` + (incSum > 0 ? ` · Przychody: ${fmtPln(incSum)}` : '');
    $('csvConfirmImportBtn').disabled = sel.length === 0;
  }

  // --- SETTINGS MODAL ---
  function renderSettingsModal() {
    $('setPlansBody').innerHTML = data.categories.map(c => {
      const isFwn = c.group_type === 'fwn';
      const displayVal = isFwn ? Number(c.monthly_plan) * 12 : Number(c.monthly_plan);
      return `
      <tr>
        <td>${pillHtml(c.name, c.color)}</td>
        <td class="muted">${isFwn ? 'FWN (rocznie)' : 'Budżet miesięczny'}</td>
        <td class="num"><input type="text" class="inline-edit cat-plan-inp" data-id="${c.id}" data-fwn="${isFwn ? '1' : '0'}" value="${displayVal.toFixed(2).replace('.', ',')}" title="${isFwn ? 'Plan roczny FWN (zł/rok)' : 'Plan miesięczny (zł/mies.)'}" /></td>
        <td class="num"><button type="button" class="btn btn-sm save-cat-btn" data-id="${c.id}" data-fwn="${isFwn ? '1' : '0'}">Zapisz</button></td>
      </tr>
    `;
    }).join('');

    const fwnAnnualSum = data.categories.filter(c => c.group_type === 'fwn').reduce((s, c) => s + Number(c.monthly_plan || 0) * 12, 0);
    const fwnMonthlyCalc = Math.round((fwnAnnualSum / 12) * 100) / 100;
    if ($('fwnAnnualSummaryBar')) {
      $('fwnAnnualSummaryBar').innerHTML = `
        <div><strong>Roczna składka FWN (suma podkategorii):</strong> ${fmtPln(fwnAnnualSum)}/rok → <strong>${fmtPln(fwnMonthlyCalc)}/mies.</strong></div>
        <button type="button" id="applyFwnAnnualBtn" class="btn btn-sm" ${fwnMonthlyCalc <= 0 ? 'disabled' : ''}>Ustaw jako odpis FWN (${fmtPln(fwnMonthlyCalc)})</button>
      `;
      if ($('applyFwnAnnualBtn')) {
        $('applyFwnAnnualBtn').addEventListener('click', async () => {
          await api(`/api/month-settings/${activeMonth}`, { method: 'PUT', body: { fwn_plan_monthly: fwnMonthlyCalc } });
          toast(`Ustawiono miesięczny odpis FWN na ${fmtPln(fwnMonthlyCalc)}.`);
          await reload();
        });
      }
    }

    const invS = data.investments.settings;
    if ($('setIkeLimit')) $('setIkeLimit').value = String(invS.ike_limit).replace('.', ',');
    if ($('setIkzeLimit')) $('setIkzeLimit').value = String(invS.ikze_limit).replace('.', ',');
    if ($('setCushionMonths')) $('setCushionMonths').value = String(invS.cushion_target_months).replace('.', ',');
    if ($('setOkiLimit')) $('setOkiLimit').value = String(invS.oki_limit).replace('.', ',');
    if ($('setOkiSavLimit')) $('setOkiSavLimit').value = String(invS.oki_savings_limit ?? 25000).replace('.', ',');
    if ($('setOkiTaxRate')) $('setOkiTaxRate').value = String(invS.oki_asset_tax_rate ?? 0.85).replace('.', ',');

    document.querySelectorAll('.save-cat-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const inp = document.querySelector(`.cat-plan-inp[data-id="${btn.dataset.id}"]`);
        const val = parseNum(inp.value);
        if (Number.isNaN(val) || val < 0) return toast('Podaj poprawny limit.', 'err');
        const monthlyVal = btn.dataset.fwn === '1' ? Math.round((val / 12) * 100) / 100 : val;
        await api(`/api/categories/${btn.dataset.id}`, { method: 'PUT', body: { monthly_plan: monthlyVal } });
        toast(btn.dataset.fwn === '1' ? 'Zaktualizowano roczny plan FWN.' : 'Zaktualizowano plan kategorii.');
        await reload();
        renderSettingsModal();
      });
    });

    $('newRuleCat').innerHTML = buildCatOptions();
    $('newFixCat').innerHTML = buildCatOptions();

    $('setRulesBody').innerHTML = data.rules.map(r => `
      <tr>
        <td><strong>${esc(r.keyword)}</strong></td>
        <td>${pillHtml(r.category_name, r.category_color)}</td>
        <td class="center">${r.is_fwn ? '<span class="tag tag-fwn">FWN</span>' : '—'}</td>
        <td class="num"><button type="button" class="btn btn-danger-ghost del-rule-btn" data-id="${r.id}">🗑</button></td>
      </tr>
    `).join('');

    document.querySelectorAll('.del-rule-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        await api(`/api/rules/${btn.dataset.id}`, { method: 'DELETE' });
        await reload();
        renderSettingsModal();
      });
    });

    $('setFixedBody').innerHTML = data.fixedTemplates.map(t => `
      <tr>
        <td><strong>${esc(t.description)}</strong></td>
        <td>${pillHtml(t.category_name, t.category_color)}</td>
        <td class="num font-bold">${fmtPln(t.amount)}</td>
        <td class="num"><button type="button" class="btn btn-danger-ghost del-fix-btn" data-id="${t.id}">🗑</button></td>
      </tr>
    `).join('');

    document.querySelectorAll('.del-fix-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        await api(`/api/fixed-templates/${btn.dataset.id}`, { method: 'DELETE' });
        await reload();
        renderSettingsModal();
      });
    });

    $('pathsInfoBox').innerHTML = `Baza danych SQLite: ${esc(data.server.dbPath)}<br/>Folder backupów .xlsx: ${esc(data.server.backupDir)}`;

    if ($('setCoupleModeChk')) $('setCoupleModeChk').checked = !!data.coupleMode;
    if ($('setLanPinChk')) $('setLanPinChk').checked = !!data.lanPinRequired;
    const uList = $('setUsersList');
    if (uList) {
      const users = data.users || [];
      uList.innerHTML = users.length
        ? users.map(u => `
            <div class="row-flex" style="justify-content:space-between;padding:6px 8px;border:1px solid var(--border-subtle);border-radius:8px;">
              <div class="row-flex" style="gap:8px;">
                ${pillHtml(u.name, u.color)}
                <span class="tag ${u.hasPin ? 'tag-ok' : 'tag-muted'}">${u.hasPin ? 'PIN ustawiony' : 'Bez PIN'}</span>
              </div>
              <button type="button" class="btn btn-sm btn-danger-ghost del-user-btn" data-id="${u.id}">Usuń</button>
            </div>
          `).join('')
        : '<span class="muted" style="font-size:12.5px;">Brak profili. Dodaj 1 lub 2 osoby poniżej.</span>';
      uList.querySelectorAll('.del-user-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          await api(`/api/users/${btn.dataset.id}`, { method: 'DELETE' });
          await reload();
          renderSettingsModal();
        });
      });
    }
  }

  // --- PHONE MODAL ---
  function renderPhoneModal() {
    const s = data.server;
    const body = $('phoneModalBody');
    const urls = (Array.isArray(s.lanUrls) && s.lanUrls.length)
      ? s.lanUrls
      : (s.lanUrl ? [{ name: 'Wi-Fi / LAN', ip: '', kind: 'lan', url: s.lanUrl }] : []);

    if (s.lanMode && urls.length > 0) {
      let selectedIdx = 0;
      const draw = () => {
        const cur = urls[selectedIdx] || urls[0];
        const qr = window.generateQrSvg ? window.generateQrSvg(cur.url, 210) : '';
        const switcher = urls.length > 1
          ? `<div style="display:flex;flex-direction:column;gap:4px;">
              <span class="field-label" style="margin:0;">Wybierz adres sieciowy:</span>
              <div class="segmented" style="width:100%;">
                ${urls.map((u, idx) => `<button type="button" class="phone-url-btn ${idx === selectedIdx ? 'active' : ''}" data-idx="${idx}" style="flex:1;">${esc(u.kind === 'vpn' ? `${u.name} (VPN)` : u.name)}</button>`).join('')}
              </div>
            </div>`
          : '';
        body.innerHTML = `
          ${switcher}
          <div class="qr-container">${qr}</div>
          <div class="code-box" style="text-align:center;font-weight:700;">${esc(cur.url)}</div>
          <p class="section-sub" style="text-align:center;">
            ${cur.kind === 'vpn'
              ? 'Adres VPN (np. Tailscale) działa również poza domowym Wi-Fi i omija blokady routera (wymaga włączonej aplikacji VPN na telefonie).'
              : 'Upewnij się, że telefon jest w tej samej sieci Wi-Fi. Zeskanuj kod QR aparatem, a następnie wybierz <strong>„Dodaj do ekranu głównego”</strong>.'}
          </p>
          <div class="card card-pad space-y" style="background:var(--surface-alt);font-size:12px;padding:12px 14px;">
            <strong>Nie ładuje się na telefonie?</strong>
            <ol style="margin:4px 0 0 18px;line-height:1.6;">
              <li>Uruchom raz plik <code>Odblokuj_WiFi_Zapora.bat</code> (Zapora Windows domyślnie blokuje ruch przychodzący do Node.js).</li>
              <li>W Windows <em>Ustawienia → Sieć i internet</em> ustaw profil swojej domowej sieci na <strong>Sieć prywatna</strong> (nie <em>Publiczna</em>).</li>
              <li>Jeśli router blokuje komunikację między urządzeniami (<em>AP Isolation</em> / sieć dla gości), przełącz kod QR powyżej na adres <strong>Tailscale</strong> (jeśli masz Tailscale na telefonie).</li>
            </ol>
          </div>
        `;
        body.querySelectorAll('.phone-url-btn').forEach(btn => {
          btn.addEventListener('click', () => {
            selectedIdx = Number(btn.dataset.idx);
            draw();
          });
        });
      };
      draw();
    } else {
      body.innerHTML = `
        <div class="card card-pad space-y" style="background:var(--surface-alt);">
          <strong>Aktualnie działasz w trybie bezpiecznym (tylko ten komputer).</strong>
          <p class="section-sub">Aby otworzyć budżet na telefonie w domowym Wi-Fi:</p>
          <ol style="margin:6px 0 0 18px;font-size:12.5px;line-height:1.6;">
            <li>Zamknij obecne czarne okno serwera.</li>
            <li>Uruchom plik <code>Uruchom_Budzet_Telefon.bat</code>.</li>
            <li>Jeśli telefon nadal nie widzi strony, uruchom raz <code>Odblokuj_WiFi_Zapora.bat</code>.</li>
          </ol>
        </div>
        <div class="muted" style="font-size:12px;">
          <strong>A poza domem?</strong> Jeśli chcesz bezpieczny dostęp z telefonu spoza domu bez chmury i bez wystawiania portu w świat, możesz użyć prywatnego tunelu VPN (np. <strong>Tailscale</strong> lub WireGuard).
        </div>
      `;
    }
  }

  async function loadRangeExpenses() {
    if (!expDateFrom && !expDateTo) { rangeExpensesCache = null; renderWydatki(); return; }
    try {
      const qs = new URLSearchParams();
      if (expDateFrom) qs.set('from', expDateFrom);
      if (expDateTo) qs.set('to', expDateTo);
      const res = await api(`/api/expenses?${qs.toString()}`);
      rangeExpensesCache = res.expenses;
      renderWydatki();
    } catch (err) { toast(err.message, 'err'); }
  }

  async function runXlsxPreview(body) {
    try {
      const res = await api('/api/xlsx/preview', { method: 'POST', body });
      xlsxState.preview = res;
      const sm = res.summary;
      $('xlsxPreviewBox').classList.remove('hidden');
      $('xlsxStatsGrid').innerHTML = `
        <div class="card kpi"><div class="kpi-label">Nowy: Wydatki</div><div class="kpi-val">${sm.wydatki.count}</div><div class="kpi-sub">${sm.wydatki.from || '—'} → ${sm.wydatki.to || '—'}</div></div>
        <div class="card kpi"><div class="kpi-label">Stary: Koszty</div><div class="kpi-val">${sm.koszty.count}</div><div class="kpi-sub">${sm.koszty.from || '—'} → ${sm.koszty.to || '—'}</div></div>
        <div class="card kpi"><div class="kpi-label">Przychody</div><div class="kpi-val">${sm.przychody.count}</div><div class="kpi-sub">${sm.przychody.from || '—'} → ${sm.przychody.to || '—'}</div></div>
        <div class="card kpi"><div class="kpi-label">Klasy aktywów</div><div class="kpi-val">${sm.assets.count}</div><div class="kpi-sub">arkusz Stan Konta</div></div>
      `;
      $('xlsxOptWydatkiLabel').textContent = `Nowy arkusz Wydatki (${sm.wydatki.count} wpisów, ${fmtPln(sm.wydatki.total)})`;
      const ovNote = sm.koszty.skippedOverlapMonths.length ? ` · pominięto wspólny miesiąc: ${sm.koszty.skippedOverlapMonths.join(', ')}` : '';
      $('xlsxOptKosztyLabel').textContent = `Stary arkusz Koszty (${sm.koszty.count} wpisów, ${fmtPln(sm.koszty.total)}${ovNote})`;
      $('xlsxOptPrzychodyLabel').textContent = `Arkusz Przychody (${sm.przychody.count} wpisów, ${fmtPln(sm.przychody.total)})`;
      $('xlsxOptAssetsLabel').textContent = `Zastąp klasy aktywów ze Stan Konta (${sm.assets.count} klas)`;

      const sampleRows = [...res.samples.wydatki, ...res.samples.koszty];
      $('xlsxSamplePreview').innerHTML = `<table><thead><tr><th>Data</th><th>Opis</th><th>Kategoria</th><th class="num">Kwota</th><th>Źródło</th></tr></thead><tbody>` +
        sampleRows.map(r => `<tr><td class="muted">${esc(fmtDatePl(r.date))}</td><td><strong>${esc(r.description)}</strong></td><td>${esc(r.category_name)}${r.is_fwn ? ' <span class="tag tag-fwn">FWN</span>' : ''}</td><td class="num">${fmtPln(r.amount)}</td><td class="muted">${r.source === 'xlsx_wydatki' ? 'Wydatki' : 'Koszty'}</td></tr>`).join('') +
        `</tbody></table>`;

      $('xlsxConfirmImportBtn').disabled = false;
      $('xlsxFootInfo').textContent = `Wykryto arkusze: ${res.sheetsFound.join(', ')}`;
    } catch (err) { toast(err.message, 'err'); }
  }

  // --- EVENTS ---
  function bindEvents() {
    // Tabs
    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.addEventListener('click', () => { activeTab = btn.dataset.tab; renderHeader(); });
    });

    $('toggleDateRangeBtn').addEventListener('click', () => $('expPeriodBar').classList.toggle('hidden'));
    document.querySelectorAll('#periodGranSeg button').forEach(btn => {
      btn.addEventListener('click', () => { periodGranularity = btn.dataset.val; loadPeriodSummary(); });
    });
    $('toggleAllHistoryBtn').addEventListener('click', () => { showAllHistory = !showAllHistory; renderPlanHistoryTable(); });
    $('toggleAllInvTxBtn').addEventListener('click', () => { showAllInvTx = !showAllInvTx; renderInwestycje(); });

    // Import Hub modal
    $('openImportHubBtn').addEventListener('click', () => $('importHubModal').classList.remove('hidden'));
    $('hubOpenCsvBtn').addEventListener('click', () => {
      $('importHubModal').classList.add('hidden');
      $('csvProfileSelect').innerHTML = `<option value="">— Auto-detekcja —</option>` +
        data.csvProfiles.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
      $('csvModal').classList.remove('hidden');
    });
    $('hubOpenXlsxBtn').addEventListener('click', () => {
      $('importHubModal').classList.add('hidden');
      $('xlsxLoadLocalBtn').classList.toggle('hidden', !data.server.localFinanseXlsx);
      $('xlsxModal').classList.remove('hidden');
    });

    // Compact Month-Picker bar & popover
    initDatePlWrappers();
    const jumpToMonth = (ym) => {
      activeMonth = ym;
      expDateFrom = ''; expDateTo = '';
      setDatePlInput('expDateFrom', '');
      setDatePlInput('expDateTo', '');
      rangeExpensesCache = null;
      closeMonthPopover();
      reload();
    };
    $('periodPrevBtn').addEventListener('click', () => jumpToMonth(shiftMonthKey(activeMonth, -1)));
    $('periodNextBtn').addEventListener('click', () => jumpToMonth(shiftMonthKey(activeMonth, 1)));
    $('periodTodayBtn').addEventListener('click', () => jumpToMonth(currentCalendarMonth()));
    $('periodTriggerBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      const pop = $('monthPopover');
      const willOpen = pop.classList.contains('hidden');
      if (willOpen) {
        popoverYear = Number(activeMonth.slice(0, 4));
        renderMonthPopover();
        pop.classList.remove('hidden');
        $('periodTriggerBtn').setAttribute('aria-expanded', 'true');
      } else {
        closeMonthPopover();
      }
    });
    $('monthPopover').addEventListener('click', (e) => e.stopPropagation());
    $('mpPrevYearBtn').addEventListener('click', () => { popoverYear -= 1; renderMonthPopover(); });
    $('mpNextYearBtn').addEventListener('click', () => { popoverYear += 1; renderMonthPopover(); });
    $('mpTodayBtn').addEventListener('click', () => jumpToMonth(currentCalendarMonth()));
    $('mpLatestBtn').addEventListener('click', () => {
      const keys = Object.keys(data.monthActivity || {}).sort();
      jumpToMonth(keys.length ? keys[keys.length - 1] : currentCalendarMonth());
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.month-popover-wrap')) closeMonthPopover();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeMonthPopover();
    });

    // Date range filter (dd/mm/rrrr)
    $('expDateFrom').addEventListener('change', e => {
      const raw = e.target.value.trim();
      if (!raw) { expDateFrom = ''; loadRangeExpenses(); return; }
      const iso = parseDatePl(raw);
      if (!iso) return toast('Wpisz datę „Od” w formacie dd/mm/rrrr.', 'err');
      e.target.value = fmtDatePl(iso);
      expDateFrom = iso;
      loadRangeExpenses();
    });
    $('expDateTo').addEventListener('change', e => {
      const raw = e.target.value.trim();
      if (!raw) { expDateTo = ''; loadRangeExpenses(); return; }
      const iso = parseDatePl(raw);
      if (!iso) return toast('Wpisz datę „Do” w formacie dd/mm/rrrr.', 'err');
      e.target.value = fmtDatePl(iso);
      expDateTo = iso;
      loadRangeExpenses();
    });
    $('expClearRangeBtn').addEventListener('click', () => {
      expDateFrom = ''; expDateTo = '';
      setDatePlInput('expDateFrom', '');
      setDatePlInput('expDateTo', '');
      rangeExpensesCache = null;
      renderWydatki();
    });
    if ($('expSortSelect')) {
      $('expSortSelect').addEventListener('change', e => {
        expSort = e.target.value;
        renderWydatki();
      });
    }
    const mergeCheck = $('expMergeDupesCheck');
    if (mergeCheck) {
      mergeCheck.addEventListener('change', e => {
        expMergeDupes = e.target.checked;
        renderWydatki();
      });
    }

    $('xlsxLoadLocalBtn').addEventListener('click', () => {
      xlsxState.useLocalFile = true;
      xlsxState.contentBase64 = null;
      runXlsxPreview({ useLocalFile: true });
    });
    const handleXlsxFile = (file) => {
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        xlsxState.useLocalFile = false;
        xlsxState.contentBase64 = reader.result;
        runXlsxPreview({ contentBase64: reader.result });
      };
      reader.readAsDataURL(file);
    };
    $('xlsxDropzone').addEventListener('click', () => $('xlsxFileInput').click());
    $('xlsxFileInput').addEventListener('change', e => handleXlsxFile(e.target.files[0]));
    $('xlsxDropzone').addEventListener('dragover', e => { e.preventDefault(); $('xlsxDropzone').classList.add('dragover'); });
    $('xlsxDropzone').addEventListener('dragleave', () => $('xlsxDropzone').classList.remove('dragover'));
    $('xlsxDropzone').addEventListener('drop', e => { e.preventDefault(); $('xlsxDropzone').classList.remove('dragover'); handleXlsxFile(e.dataTransfer.files[0]); });
    $('xlsxConfirmImportBtn').addEventListener('click', async () => {
      try {
        const res = await api('/api/xlsx/import', {
          method: 'POST',
          body: {
            useLocalFile: xlsxState.useLocalFile,
            contentBase64: xlsxState.contentBase64,
            options: {
              importWydatki: $('xlsxOptWydatki').checked,
              importKoszty: $('xlsxOptKoszty').checked,
              importPrzychody: $('xlsxOptPrzychody').checked,
              importAssets: $('xlsxOptAssets').checked,
              clearDemoFirst: $('xlsxOptClearDemo').checked
            }
          }
        });
        $('xlsxModal').classList.add('hidden');
        if (res.result.latestMonth) activeMonth = res.result.latestMonth;
        toast(`Zaimportowano: Wydatki ${res.result.addedWydatki}, Koszty ${res.result.addedKoszty}, Przychody ${res.result.addedPrzychody}.`);
        await reload();
      } catch (err) { toast(err.message, 'err'); }
    });
    // Month shift replaced by global sticky Year/Month bar

    // Theme
    $('themeToggleBtn').addEventListener('click', () => {
      const dark = document.documentElement.classList.toggle('dark');
      $('themeIcon').textContent = dark ? 'Jasny' : 'Ciemny';
      try { localStorage.setItem('budzet_theme', dark ? 'dark' : 'light'); } catch (_) {}
    });
    $('themeIcon').textContent = document.documentElement.classList.contains('dark') ? 'Jasny' : 'Ciemny';

    // Close modals
    document.querySelectorAll('[data-close]').forEach(btn => {
      btn.addEventListener('click', () => $(btn.dataset.close).classList.add('hidden'));
    });

    // Header buttons
    $('backupXlsxBtn').addEventListener('click', async () => {
      try {
        window.location.href = `/api/backup/download?month=${encodeURIComponent(activeMonth)}`;
        toast('Zapisano i rozpoczęto pobieranie backupu .xlsx (5 arkuszy z formułami).');
        setTimeout(reload, 800);
      } catch (err) { toast(err.message, 'err'); }
    });
    $('openPhoneBtn').addEventListener('click', () => { renderPhoneModal(); $('phoneModal').classList.remove('hidden'); });
    $('openSettingsBtn').addEventListener('click', () => { renderSettingsModal(); $('settingsModal').classList.remove('hidden'); });
    $('clearDemoBtn').addEventListener('click', async () => {
      if (!confirm('Czy wyczyścić wszystkie dane przykładowe i zacząć od zera? (Kategorie, plany i reguły zostaną zachowane.)')) return;
      await api('/api/reset-demo', { method: 'POST' });
      toast('Wyczyszczono dane przykładowe. Możesz wpisywać własny budżet!');
      await reload();
    });

    // Quick add live expression preview + live auto-rule
    const updateQaPreview = () => {
      const raw = $('qaAmount').value.trim();
      const out = $('qaExprPreview');
      if (!raw) { out.textContent = ''; out.classList.remove('err'); return; }
      const r = evaluateMathExpr(raw);
      if (r.error) {
        out.textContent = r.error;
        out.classList.add('err');
      } else if (r.multiplyInfo) {
        out.textContent = `= ${fmtPln(r.value)} (${r.multiplyInfo.qty} szt. × ${r.multiplyInfo.unitPrice.toFixed(2).replace('.', ',')})`;
        out.classList.remove('err');
      } else if (r.isExpr) {
        out.textContent = `= ${fmtPln(r.value)}`;
        out.classList.remove('err');
      } else {
        out.textContent = '';
        out.classList.remove('err');
      }
    };
    $('qaAmount').addEventListener('input', updateQaPreview);

    $('qaDesc').addEventListener('input', () => {
      const hit = matchLocalRule($('qaDesc').value);
      const hint = $('qaAutoHint');
      if (hit) {
        $('qaCategory').value = hit.category_id;
        $('qaFwn').checked = !!hit.is_fwn;
        hint.textContent = `Auto: ${hit.category_name}${hit.is_fwn ? ' · FWN' : ''}`;
        hint.classList.remove('hidden');
      } else {
        hint.classList.add('hidden');
      }
    });
    $('qaCategory').addEventListener('change', () => {
      if (catById($('qaCategory').value)?.group_type === 'fwn') $('qaFwn').checked = true;
    });
    $('quickAddForm').addEventListener('submit', async e => {
      e.preventDefault();
      const exprRes = evaluateMathExpr($('qaAmount').value);
      if (exprRes.error || exprRes.value <= 0) return toast('Podaj poprawną kwotę lub wyrażenie (np. 3x4,8 lub 15+7,5).', 'err');
      let desc = $('qaDesc').value.trim();
      if (exprRes.multiplyInfo && !desc.includes('×')) {
        desc += ` (${exprRes.multiplyInfo.qty} × ${exprRes.multiplyInfo.unitPrice.toFixed(2).replace('.', ',')} zł)`;
      }
      const rawQaDate = $('qaDate').value.trim();
      const qaDateIso = rawQaDate ? parseDatePl(rawQaDate) : defaultDateForMonth(activeMonth);
      if (!qaDateIso) return toast('Wpisz poprawną datę w formacie dd/mm/rrrr.', 'err');
      const catId = Number($('qaCategory').value);
      const isFwn = $('qaFwn').checked;
      const ownerId = ($('qaCoupleRow') && !$('qaCoupleRow').classList.contains('hidden') && $('qaOwner').value) ? Number($('qaOwner').value) : null;
      const isShared = ($('qaShared') && $('qaCoupleRow') && !$('qaCoupleRow').classList.contains('hidden')) ? $('qaShared').checked : true;
      try {
        await api('/api/expenses', {
          method: 'POST',
          body: {
            month: activeMonth,
            date: qaDateIso,
            description: desc,
            amount: exprRes.value,
            category_id: catId,
            is_fwn: isFwn,
            owner_id: ownerId,
            is_shared: isShared
          }
        });
        $('qaAmount').value = '';
        $('qaDesc').value = '';
        $('qaExprPreview').textContent = '';
        $('qaAutoHint').classList.add('hidden');
        $('qaAmount').focus();
        await reload();
        const normNew = desc.trim().toLowerCase().replace(/\s+/g, ' ');
        const sameMonthItems = data.expenses.filter(x =>
          x.month === qaDateIso.slice(0, 7) &&
          x.description.trim().toLowerCase().replace(/\s+/g, ' ') === normNew &&
          Number(x.category_id) === catId &&
          !!x.is_fwn === isFwn
        );
        if (sameMonthItems.length >= 2) {
          const sumSame = sameMonthItems.reduce((acc, x) => acc + Number(x.amount || 0), 0);
          toast(`Dodano: ${desc} (${fmtPln(exprRes.value)}) · suma w miesiącu (${sameMonthItems.length}×): ${fmtPln(sumSame)}`);
        } else {
          toast(`Dodano: ${desc} (${fmtPln(exprRes.value)})`);
        }
      } catch (err) { toast(err.message, 'err'); }
    });

    $('openNewSplitBtn').addEventListener('click', openSplitFromNew);
    $('applyFixedBtn').addEventListener('click', async () => {
      try {
        const res = await api('/api/expenses/apply-fixed', { method: 'POST', body: { month: activeMonth } });
        toast(res.added ? `Dodano ${res.added} stałe wydatki miesięczne.` : 'Stałe wydatki w tym miesiącu są już dodane.', res.added ? 'ok' : 'warn');
        await reload();
      } catch (err) { toast(err.message, 'err'); }
    });

    // Filters
    $('expSearch').addEventListener('input', e => { expSearch = e.target.value; renderWydatki(); });
    $('expCatFilter').addEventListener('change', e => { expCatFilter = e.target.value; renderWydatki(); });
    document.querySelectorAll('#expFwnSeg button').forEach(btn => {
      btn.addEventListener('click', () => { expFwnFilter = btn.dataset.val; renderWydatki(); });
    });
    document.querySelectorAll('#expViewSeg button').forEach(btn => {
      btn.addEventListener('click', () => { expViewMode = btn.dataset.val; renderWydatki(); });
    });

    // Track last focused numeric field for calculator insertion
    document.addEventListener('focusin', e => {
      if (e.target && e.target.tagName === 'INPUT' && e.target.id !== 'calcExprInput' && e.target.type === 'text') {
        lastAmountInput = e.target;
      }
    });

    // Floating calculator
    const updateCalcOut = () => {
      const r = evaluateMathExpr($('calcExprInput').value);
      const out = $('calcResultOut');
      if (r.error === 'empty') { out.textContent = '= 0,00 zł'; out.style.color = 'var(--primary)'; }
      else if (r.error) { out.textContent = r.error; out.style.color = 'var(--danger)'; }
      else { out.textContent = `= ${fmtPln(r.value)}`; out.style.color = 'var(--primary)'; }
    };
    const toggleCalc = () => {
      $('calcPopover').classList.toggle('hidden');
      if (!$('calcPopover').classList.contains('hidden')) $('calcExprInput').focus();
    };
    $('toggleCalcBtn').addEventListener('click', toggleCalc);
    $('qaCalcBtn').addEventListener('click', () => {
      lastAmountInput = $('qaAmount');
      if ($('qaAmount').value && !$('calcExprInput').value) $('calcExprInput').value = $('qaAmount').value;
      updateCalcOut();
      toggleCalc();
    });
    $('calcCloseBtn').addEventListener('click', () => $('calcPopover').classList.add('hidden'));
    $('calcExprInput').addEventListener('input', updateCalcOut);
    $('calcExprInput').addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const r = evaluateMathExpr($('calcExprInput').value);
        if (!r.error) $('calcExprInput').value = r.value.toFixed(2).replace('.', ',');
        updateCalcOut();
      }
    });
    document.querySelectorAll('.calc-key').forEach(btn => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.ck;
        const inp = $('calcExprInput');
        if (k === 'C') inp.value = '';
        else if (k === 'BS') inp.value = inp.value.slice(0, -1);
        else if (k === '=') {
          const r = evaluateMathExpr(inp.value);
          if (!r.error) inp.value = r.value.toFixed(2).replace('.', ',');
        } else {
          inp.value += k;
        }
        updateCalcOut();
        inp.focus();
      });
    });
    $('calcInsertBtn').addEventListener('click', () => {
      const r = evaluateMathExpr($('calcExprInput').value);
      if (r.error || r.value < 0) return toast('Najpierw oblicz poprawny wynik.', 'warn');
      const target = lastAmountInput || $('qaAmount');
      target.value = r.value.toFixed(2).replace('.', ',');
      target.dispatchEvent(new Event('input', { bubbles: true }));
      flashSaved(target);
      $('calcPopover').classList.add('hidden');
      target.focus();
      toast(`Wstawiono ${fmtPln(r.value)} do pola kwoty.`);
    });

    // Budget suggestions inside normyModal
    document.querySelectorAll('#sugMonthsSeg button').forEach(btn => {
      btn.addEventListener('click', () => loadBudgetSuggestions(Number(btn.dataset.m)));
    });
    $('applyAllSugBtn').addEventListener('click', () => {
      document.querySelectorAll('#normyInputsList input[data-suggested]').forEach(inp => {
        inp.value = Number(inp.dataset.suggested || 0).toFixed(2).replace('.', ',');
        inp.dispatchEvent(new Event('input'));
      });
      if (!$('normyReason').value.trim()) $('normyReason').value = `Korekta wg średniej z ${sugMonths} mies.`;
      toast('Wstawiono wszystkie sugerowane normy — kliknij „Zapisz nowe normy”.');
    });

    // Normy budżetu modal
    $('openNormyModalBtn').addEventListener('click', openNormyModal);
    $('normySaveBtn').addEventListener('click', async () => {
      const plans = [];
      document.querySelectorAll('.normy-cat-inp').forEach(inp => {
        const v = parseNum(inp.value);
        if (!Number.isNaN(v) && v >= 0) plans.push({ id: Number(inp.dataset.id), monthly_plan: v });
      });
      const fwnPlan = parseNum($('normyFwnInp').value);
      try {
        const res = await api('/api/budget-plans', {
          method: 'POST',
          body: {
            month: activeMonth,
            reason: $('normyReason').value.trim(),
            plans,
            fwn_plan_monthly: Number.isNaN(fwnPlan) ? undefined : fwnPlan
          }
        });
        $('normyModal').classList.add('hidden');
        toast(res.changedCount ? `Zapisano ${res.changedCount} zmian norm budżetu (nowy plan: ${fmtPln(res.total_plan_after)}).` : 'Normy nie zmieniły się.');
        await reload();
      } catch (err) { toast(err.message, 'err'); }
    });

    // Budget settings
    const saveMs = async (patch, el = null) => {
      try {
        await api(`/api/month-settings/${activeMonth}`, { method: 'PUT', body: patch });
        flashSaved(el);
        await reload();
      } catch (err) { toast(err.message, 'err'); }
    };
    $('msStartBal').addEventListener('change', e => saveMs({ start_balance: parseNum(e.target.value) || 0 }, e.target));
    $('msPrevFwn').addEventListener('change', e => saveMs({ prev_fwn_balance: parseNum(e.target.value) || 0 }, e.target));
    $('msFwnPlan').addEventListener('change', e => saveMs({ fwn_plan_monthly: parseNum(e.target.value) || 0 }, e.target));
    $('bSplitPctInput').addEventListener('change', e => {
      const p = Math.max(0, Math.min(100, Math.round(parseNum(e.target.value) || 0)));
      saveMs({ surplus_fwn_pct: p }, e.target);
    });
    document.querySelectorAll('#splitPresets .preset-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        saveMs({ surplus_fwn_pct: Number(btn.dataset.fwn) });
        toast(`Ustawiono podział nadwyżki: ${btn.dataset.fwn}% FWN / ${100 - Number(btn.dataset.fwn)}% Inwestycje.`);
      });
    });
    $('txFwnCheck').addEventListener('change', e => saveMs({ fwn_transfer_done: e.target.checked }));
    $('txInvCheck').addEventListener('change', e => saveMs({ invest_transfer_done: e.target.checked }));
    $('txFwnBookBtn').addEventListener('click', async () => {
      if (!confirm(`Dodać ${fmtPln(data.summary.fwnDepositTotal)} do salda konta FWN i oznaczyć jako przelane?`)) return;
      await api(`/api/month-settings/${activeMonth}/execute-transfers`, { method: 'POST', body: { target: 'fwn' } });
      toast('Zaksięgowano wpłatę na konto FWN!');
      await reload();
    });
    $('goToInvestWithAmountBtn').addEventListener('click', async () => {
      invDeposit = data.summary.totalInvestRecommended;
      $('invDepositInput').value = invDeposit.toFixed(2).replace('.', ',');
      activeTab = 'inwestycje';
      await reload();
      toast(`Wstawiono ${fmtPln(invDeposit)} do podziału w portfelu.`);
    });

    // Investments controls
    $('invDepositInput').addEventListener('input', () => {
      invDeposit = Math.max(0, parseNum($('invDepositInput').value) || 0);
    });
    $('invDepositInput').addEventListener('change', () => {
      invDeposit = Math.max(0, parseNum($('invDepositInput').value) || 0);
      reload();
    });
    $('fillDepositFromBudgetBtn').addEventListener('click', () => {
      invDeposit = data.summary.totalInvestRecommended;
      $('invDepositInput').value = invDeposit.toFixed(2).replace('.', ',');
      reload();
    });
    bindSegmented('#invWrapperSeg', val => { invWrapperFilter = val; reload(); });
    document.querySelectorAll('#invDepositTargetSeg button').forEach(btn => {
      btn.addEventListener('click', () => {
        const v = btn.dataset.val;
        if (invDepositTargets.has(v)) {
          if (invDepositTargets.size > 1) invDepositTargets.delete(v);
        } else {
          invDepositTargets.add(v);
        }
        reload();
      });
    });
    bindSegmented('#invHorizonSeg', val => { invHorizonFilter = val; reload(); });
    bindSegmented('#invChartRangeSeg', val => {
      invChartRange = val;
      if (data && data.investments) renderInvChart(data.investments.snapshots);
    });
    if ($('assetKind')) {
      $('assetKind').addEventListener('change', () => {
        if ($('assetPlShareWrap')) $('assetPlShareWrap').classList.toggle('hidden', $('assetKind').value !== 'etf_pl');
      });
    }
    bindSegmented('#invGroupSeg', val => { invGroupByName = val === 'grouped'; renderInvestments(); });
    $('invCpiInput').addEventListener('change', async e => {
      const v = parseNum(e.target.value);
      if (Number.isNaN(v) || v < 0) return;
      await api('/api/meta-settings', { method: 'PUT', body: { cpi_annual: v } });
      flashSaved(e.target);
      await reload();
    });
    $('invBandInput').addEventListener('change', async e => {
      const v = parseNum(e.target.value);
      if (Number.isNaN(v) || v < 0) return;
      await api('/api/meta-settings', { method: 'PUT', body: { rebalance_band_pp: v } });
      flashSaved(e.target);
      await reload();
    });
    if ($('inflationForm')) {
      $('inflationForm').addEventListener('submit', async e => {
        e.preventDefault();
        const month = $('infMonth').value;
        const cpi = parseNum($('infCpi').value);
        if (!month || Number.isNaN(cpi)) return toast('Podaj miesiąc i poprawną wartość CPI % lub indeks GUS.', 'err');
        await api('/api/inflation', { method: 'POST', body: { month, cpi_yoy_pct: cpi, note: $('infNote').value.trim() } });
        $('infCpi').value = ''; $('infNote').value = '';
        toast('Zapisano odczyt inflacji.');
        await reload();
      });
    }
    if ($('inflationBulkForm')) {
      $('inflationBulkForm').addEventListener('submit', async e => {
        e.preventDefault();
        const rawText = $('infBulkText').value.trim();
        if (!rawText) return toast('Wklej wartości z Excela/GUS.', 'err');
        try {
          const res = await api('/api/inflation/bulk', {
            method: 'POST',
            body: { startMonth: $('infBulkStartMonth').value, rawText }
          });
          $('infBulkText').value = '';
          toast(`Zaimportowano ${res.imported} odczytów inflacji.`);
          await reload();
        } catch (err) { toast(err.message, 'err'); }
      });
    }
    // Prevent action buttons inside collapsible <summary> from toggling the panel
    document.querySelectorAll('.collapsible-summary button').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
    });
    $('openInvTxModalBtn2').addEventListener('click', () => openInvTxModal());
    $('openInvTxEmptyBtn').addEventListener('click', () => openInvTxModal());
    if ($('openReadingsModalBtn')) {
      $('openReadingsModalBtn').addEventListener('click', () => {
        $('invReadingDate').value = new Date().toISOString().slice(0, 10);
        const assets = (data.investments && data.investments.assets) || [];
        $('invReadingTableBody').innerHTML = assets.map(a => `
          <tr data-asset-id="${a.id}">
            <td>
              <div class="row-flex" style="gap:6px;">
                ${pillHtml(a.name, a.color)}
                <span class="wrapper-badge ${a.account_wrapper}">${wrapperLabel(a.account_wrapper)}</span>
              </div>
            </td>
            <td class="num"><input type="text" inputmode="decimal" class="reading-deposit" placeholder="0,00" style="width:120px;text-align:right;" /></td>
            <td class="num"><input type="text" inputmode="decimal" class="reading-value" value="${Number(a.current_value).toFixed(2).replace('.', ',')}" style="width:130px;text-align:right;" /></td>
          </tr>
        `).join('');
        $('invReadingModal').classList.remove('hidden');
      });
    }
    if ($('invReadingForm')) {
      $('invReadingForm').addEventListener('submit', async e => {
        e.preventDefault();
        const date = $('invReadingDate').value;
        const saveSnap = $('invReadingSaveSnap').checked;
        const readings = [];
        document.querySelectorAll('#invReadingTableBody tr').forEach(tr => {
          const id = Number(tr.dataset.assetId);
          const depRaw = tr.querySelector('.reading-deposit').value.trim();
          const valRaw = tr.querySelector('.reading-value').value.trim();
          const deposit = depRaw ? parseNum(depRaw) : 0;
          const current_value = valRaw ? parseNum(valRaw) : undefined;
          if ((deposit && deposit > 0) || (current_value !== undefined && !Number.isNaN(current_value))) {
            readings.push({ asset_id: id, deposit: deposit || 0, current_value });
          }
        });
        if (!readings.length) return toast('Brak zmian do zapisania.', 'warn');
        try {
          const res = await api('/api/investments/readings', {
            method: 'POST',
            body: { date, readings, saveSnapshotMonth: saveSnap ? date.slice(0, 7) : null }
          });
          $('invReadingModal').classList.add('hidden');
          toast(`Zapisano odczyty (${res.updatedCount}) i wpłaty (${res.txCount}).`);
          await reload();
        } catch (err) { toast(err.message, 'err'); }
      });
    }
    $('addAssetBtn').addEventListener('click', () => openAssetModal(null));
    $('txModalAddAssetLink').addEventListener('click', () => {
      $('invTxModal').classList.add('hidden');
      openAssetModal(null);
    });

    // Asset modal controls
    document.querySelectorAll('#assetPresets .preset-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        $('assetName').value = btn.dataset.name;
        assetModalColor = btn.dataset.color || '#1e3a5f';
        document.querySelectorAll('#assetColors .color-swatch').forEach(s => s.classList.toggle('active', s.dataset.color === assetModalColor));
        updateAssetWeightHint();
      });
    });
    document.querySelectorAll('#assetWrapperSeg button').forEach(btn => {
      btn.addEventListener('click', () => {
        assetModalWrapper = btn.dataset.val;
        document.querySelectorAll('#assetWrapperSeg button').forEach(b => b.classList.toggle('active', b === btn));
        updateAssetWrapperDesc();
      });
    });
    document.querySelectorAll('#assetColors .color-swatch').forEach(sw => {
      sw.addEventListener('click', () => {
        assetModalColor = sw.dataset.color;
        document.querySelectorAll('#assetColors .color-swatch').forEach(s => s.classList.toggle('active', s === sw));
      });
    });
    $('assetName').addEventListener('input', updateAssetExistingAccountsHint);
    $('assetWeight').addEventListener('input', updateAssetWeightHint);
    $('assetSaveBtn').addEventListener('click', async () => {
      const name = $('assetName').value.trim();
      if (!name) return toast('Podaj nazwę klasy aktywów.', 'err');
      const weight = parseNum($('assetWeight').value) || 0;
      const contrib = parseNum($('assetContrib').value) || 0;
      const valRaw = $('assetValue').value.trim();
      const curVal = valRaw ? (parseNum(valRaw) || 0) : contrib;
      try {
        if (editingAssetId) {
          await api(`/api/investments/assets/${editingAssetId}`, {
            method: 'PUT',
            body: {
              name,
              color: assetModalColor,
              account_wrapper: assetModalWrapper,
              asset_kind: $('assetKind') ? $('assetKind').value : 'equity_pl',
              pl_share_pct: $('assetPlShare') ? (parseNum($('assetPlShare').value) ?? 100) : 100,
              horizon: $('assetHorizon') ? $('assetHorizon').value : 'medium_5_10',
              target_weight: weight,
              contributed_total: contrib,
              current_value: curVal
            }
          });
          toast(`Zaktualizowano klasę: ${name}.`);
        } else {
          await api('/api/investments/assets', {
            method: 'POST',
            body: {
              name,
              color: assetModalColor,
              account_wrapper: assetModalWrapper,
              asset_kind: $('assetKind') ? $('assetKind').value : 'equity_pl',
              pl_share_pct: $('assetPlShare') ? (parseNum($('assetPlShare').value) ?? 100) : 100,
              horizon: $('assetHorizon') ? $('assetHorizon').value : 'medium_5_10',
              target_weight: weight,
              contributed_total: contrib,
              contributed_quarter: contrib,
              current_value: curVal
            }
          });
          toast(`Dodano klasę aktywów: ${name} (${wrapperLabel(assetModalWrapper)}).`);
        }
        editingAssetId = null;
        $('assetModal').classList.add('hidden');
        await reload();
      } catch (err) { toast(err.message, 'err'); }
    });

    // Inv TX modal controls
    document.querySelectorAll('#txModalTypeSeg button').forEach(btn => {
      btn.addEventListener('click', () => {
        txModalType = btn.dataset.val;
        document.querySelectorAll('#txModalTypeSeg button').forEach(b => b.classList.toggle('active', b === btn));
        updateTxModalEffect();
      });
    });
    $('txModalAsset').addEventListener('change', updateTxModalEffect);
    $('txModalAmount').addEventListener('input', updateTxModalEffect);
    $('txModalSaveBtn').addEventListener('click', async () => {
      const assetId = Number($('txModalAsset').value);
      const amount = parseNum($('txModalAmount').value);
      if (!assetId) return toast('Najpierw dodaj klasę aktywów.', 'err');
      if (Number.isNaN(amount) || amount <= 0) return toast('Podaj poprawną kwotę operacji.', 'err');
      const rawTxDate = $('txModalDate').value.trim();
      const txDateIso = rawTxDate ? parseDatePl(rawTxDate) : new Date().toISOString().slice(0, 10);
      if (!txDateIso) return toast('Wpisz poprawną datę operacji w formacie dd/mm/rrrr.', 'err');
      try {
        await api('/api/investments/transactions', {
          method: 'POST',
          body: {
            date: txDateIso,
            asset_id: assetId,
            tx_type: txModalType,
            amount,
            note: $('txModalNote').value.trim()
          }
        });
        $('invTxModal').classList.add('hidden');
        if (txModalType === 'buy' && invDeposit > 0) {
          invDeposit = Math.max(0, Math.round((invDeposit - amount) * 100) / 100);
          $('invDepositInput').value = invDeposit > 0 ? invDeposit.toFixed(2).replace('.', ',') : '';
        }
        toast(`Zapisano operację (${fmtPln(amount)}) i zaktualizowano portfel.`);
        await reload();
      } catch (err) { toast(err.message, 'err'); }
    });

    // Manual RSS refresh from marciniwuc.com
    $('refreshFboBtn').addEventListener('click', async () => {
      const btn = $('refreshFboBtn');
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Pobieranie...';
      try {
        const res = await api('/api/fbo-feed/refresh', { method: 'POST' });
        data.fboFeed = { items: res.items, updatedAt: res.updatedAt };
        renderFboFeed();
        toast(`Pobrano ${res.items.length} najnowszych wpisów z marciniwuc.com.`);
      } catch (err) {
        toast(err.message, 'warn');
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    });

    document.querySelectorAll('#invModeSeg button').forEach(btn => {
      btn.addEventListener('click', () => { invMode = btn.dataset.val; reload(); });
    });
    if ($('applyRebalanceBtn')) {
      $('applyRebalanceBtn').addEventListener('click', async () => {
        if (invDeposit <= 0 && invMode === 'buy_only') return toast('Wpisz kwotę nowej wpłaty do rozdzielenia.', 'warn');
        if (!confirm('Zaksięgować wyliczone transakcje do wkładu od początku, kwartalnego i wartości aktywów oraz zapisać snapshot?')) return;
        await api('/api/investments/apply-rebalance', {
          method: 'POST',
          body: { deposit: invDeposit, mode: invMode, saveSnapshotMonth: activeMonth }
        });
        invDeposit = 0;
        $('invDepositInput').value = '';
        toast('Zaksięgowano wpłaty i zapisano snapshot miesiąca!');
        await reload();
      });
    }
    $('saveCurrentSnapBtn').addEventListener('click', async () => {
      const t = data.investments.totals;
      await api('/api/investments/snapshots', {
        method: 'POST',
        body: { month: activeMonth, total_value: t.current_value, total_contributed: t.contributed_total, note: 'Zapisano ręcznie' }
      });
      toast(`Zapisano snapshot portfela za ${activeMonth}.`);
      await reload();
    });

    // Income form
    $('incomeForm').addEventListener('submit', async e => {
      e.preventDefault();
      const amount = parseNum($('incAmount').value);
      if (Number.isNaN(amount) || amount <= 0) return toast('Podaj poprawną kwotę przychodu.', 'err');
      const rawIncDate = $('incDate').value.trim();
      const incDateIso = rawIncDate ? parseDatePl(rawIncDate) : defaultDateForMonth(activeMonth);
      if (!incDateIso) return toast('Wpisz poprawną datę przychodu w formacie dd/mm/rrrr.', 'err');
      await api('/api/incomes', {
        method: 'POST',
        body: { month: activeMonth, date: incDateIso, source: $('incSource').value.trim(), amount }
      });
      $('incSource').value = '';
      $('incAmount').value = '';
      toast('Dodano przychód.');
      await reload();
    });

    // Accounts & Liabilities (clean modal instead of prompt)
    $('addAccountBtn').addEventListener('click', () => openAccountModal('savings'));
    $('addLiabilityBtn').addEventListener('click', () => openAccountModal('liability'));
    $('accModalType').addEventListener('change', e => {
      const isLiab = e.target.value === 'liability';
      $('accModalPromoWrap').classList.toggle('hidden', isLiab);
      $('accountModalTitle').textContent = isLiab ? 'Dodaj zobowiązanie (kredyt / rata)' : 'Dodaj konto lub lokatę';
    });
    $('accModalSaveBtn').addEventListener('click', async () => {
      const type = $('accModalType').value;
      const name = $('accModalName').value.trim();
      if (!name) return toast('Podaj nazwę konta lub zobowiązania.', 'err');
      const balance = parseNum($('accModalBalance').value) || 0;
      const rate = parseNum($('accModalRate').value) || 0;
      const isLiab = type === 'liability' ? 1 : 0;
      const colorMap = { savings: '#15803d', fwn: '#b45309', free_invest: '#6d28d9', ror: '#1e3a5f', liability: '#b91c1c' };
      let promoIso = '';
      if (!isLiab) {
        const rawPromo = $('accModalPromo').value.trim();
        if (rawPromo) {
          promoIso = parseDatePl(rawPromo);
          if (!promoIso) return toast('Wpisz poprawną datę końca promocji w formacie dd/mm/rrrr.', 'err');
        }
      }
      try {
        await api('/api/accounts', {
          method: 'POST',
          body: {
            name,
            type,
            balance,
            annual_rate: rate,
            color: colorMap[type] || '#1e3a5f',
            is_liability: isLiab,
            promo_end_date: promoIso
          }
        });
        $('accountModal').classList.add('hidden');
        toast(isLiab ? `Dodano zobowiązanie: ${name}.` : `Dodano konto: ${name}.`);
        await reload();
      } catch (err) { toast(err.message, 'err'); }
    });
    $('recActual').addEventListener('input', updateReconcile);

    // Split modal actions
    $('splitTotal').addEventListener('input', () => renderSplitParts());
    $('splitAddPartBtn').addEventListener('click', () => {
      const alt = data.categories.find(c => c.name === 'INNE')?.id || data.categories[0].id;
      splitContext.parts.push({ description: 'Wydzielona część', amount: 0, category_id: alt, is_fwn: false, isRemainder: false });
      renderSplitParts();
    });
    $('splitSaveBtn').addEventListener('click', async () => {
      const total = parseNum($('splitTotal').value);
      const rawSplitDate = $('splitDate').value.trim();
      const splitDateIso = rawSplitDate ? parseDatePl(rawSplitDate) : defaultDateForMonth(activeMonth);
      if (!splitDateIso) return toast('Wpisz poprawną datę paragonu w formacie dd/mm/rrrr.', 'err');
      try {
        await api('/api/expenses/split', {
          method: 'POST',
          body: {
            totalAmount: total,
            date: splitDateIso,
            baseDescription: $('splitBaseDesc').value.trim(),
            replaceExpenseId: splitContext.replaceExpenseId,
            existingGroupId: splitContext.existingGroupId,
            items: splitContext.parts
          }
        });
        $('splitModal').classList.add('hidden');
        toast('Zapisano podzielony paragon!');
        await reload();
      } catch (err) { toast(err.message, 'err'); }
    });

    // CSV modal now opened from Import Hub modal
    const handleFile = (file) => {
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        csvState.contentBase64 = reader.result;
        csvState.rawText = null;
        runCsvPreview();
      };
      reader.readAsDataURL(file);
    };
    $('csvDropzone').addEventListener('click', () => $('csvFileInput').click());
    $('csvFileInput').addEventListener('change', e => handleFile(e.target.files[0]));
    $('csvDropzone').addEventListener('dragover', e => { e.preventDefault(); $('csvDropzone').classList.add('dragover'); });
    $('csvDropzone').addEventListener('dragleave', () => $('csvDropzone').classList.remove('dragover'));
    $('csvDropzone').addEventListener('drop', e => {
      e.preventDefault();
      $('csvDropzone').classList.remove('dragover');
      handleFile(e.dataTransfer.files[0]);
    });
    $('csvApplyMapBtn').addEventListener('click', () => {
      if (!csvState.contentBase64 && !csvState.rawText) return toast('Najpierw wybierz plik CSV.', 'warn');
      runCsvPreview({
        encoding: $('csvEncodingSel').value,
        separator: $('csvSepSel').value || undefined,
        date_col: Number($('csvDateCol').value),
        desc_cols: [Number($('csvDescCol').value)],
        amount_col: Number($('csvAmountCol').value)
      });
    });
    $('csvSaveProfileBtn').addEventListener('click', async () => {
      const name = $('csvProfileName').value.trim();
      if (!name || !csvState.preview) return toast('Podaj nazwę profilu i załaduj plik CSV.', 'warn');
      await api('/api/csv/profiles', {
        method: 'POST',
        body: {
          name,
          separator: $('csvSepSel').value || csvState.preview.separator,
          encoding: $('csvEncodingSel').value,
          date_col: Number($('csvDateCol').value),
          desc_cols: String($('csvDescCol').value),
          amount_col: Number($('csvAmountCol').value),
          header_row: csvState.preview.header_row
        }
      });
      toast(`Zapisano profil banku: ${name}`);
      await reload();
    });
    $('csvProfileSelect').addEventListener('change', e => {
      const pid = Number(e.target.value);
      if (!pid || (!csvState.contentBase64 && !csvState.rawText)) return;
      const prof = data.csvProfiles.find(p => Number(p.id) === pid);
      if (!prof) return;
      runCsvPreview({
        separator: prof.separator,
        encoding: prof.encoding,
        date_col: prof.date_col,
        desc_cols: String(prof.desc_cols).split(',').map(Number),
        amount_col: prof.amount_col,
        debit_col: prof.debit_col,
        credit_col: prof.credit_col,
        header_row: prof.header_row
      });
    });
    $('csvIncludeIncomes').addEventListener('change', renderCsvPreview);
    $('csvSelectAll').addEventListener('change', e => {
      const showInc = $('csvIncludeIncomes').checked;
      csvState.rows.forEach(r => { if (showInc || r.kind === 'expense') r.selected = e.target.checked; });
      renderCsvPreview();
    });
    $('csvConfirmImportBtn').addEventListener('click', async () => {
      const showInc = $('csvIncludeIncomes').checked;
      const toImport = csvState.rows.filter(r => r.selected && (showInc || r.kind === 'expense'));
      if (!toImport.length) return;
      try {
        const res = await api('/api/csv/import', { method: 'POST', body: { rows: toImport } });
        $('csvModal').classList.add('hidden');
        if (toImport[0]) activeMonth = toImport[0].date.slice(0, 7);
        toast(`Zaimportowano: ${res.importedExpenses} wydatków, ${res.importedIncomes} przychodów.`);
        await reload();
      } catch (err) { toast(err.message, 'err'); }
    });

    // Settings modal sub-tabs & forms
    document.querySelectorAll('#settingsSubTabs button').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#settingsSubTabs button').forEach(b => b.classList.toggle('active', b === btn));
        document.querySelectorAll('.set-panel').forEach(p => p.classList.toggle('hidden', p.id !== `set-${btn.dataset.sub}`));
      });
    });
    $('addCatForm').addEventListener('submit', async e => {
      e.preventDefault();
      await api('/api/categories', {
        method: 'POST',
        body: { name: $('newCatName').value.trim(), group_type: $('newCatGroup').value, monthly_plan: parseNum($('newCatPlan').value) || 0 }
      });
      $('newCatName').value = ''; $('newCatPlan').value = '';
      await reload(); renderSettingsModal();
    });
    $('addRuleForm').addEventListener('submit', async e => {
      e.preventDefault();
      await api('/api/rules', {
        method: 'POST',
        body: { keyword: $('newRuleKw').value.trim(), category_id: Number($('newRuleCat').value), is_fwn: $('newRuleFwn').checked }
      });
      $('newRuleKw').value = '';
      await reload(); renderSettingsModal();
    });
    $('addFixedForm').addEventListener('submit', async e => {
      e.preventDefault();
      await api('/api/fixed-templates', {
        method: 'POST',
        body: { description: $('newFixDesc').value.trim(), category_id: Number($('newFixCat').value), amount: parseNum($('newFixAmount').value) }
      });
      $('newFixDesc').value = ''; $('newFixAmount').value = '';
      await reload(); renderSettingsModal();
    });
    $('resetDemoBtnModal').addEventListener('click', async () => {
      if (!confirm('Czy na pewno wyczyścić wszystkie transakcje, snapshoty i salda kont?')) return;
      await api('/api/reset-demo', { method: 'POST' });
      $('settingsModal').classList.add('hidden');
      toast('Dane wyczyszczone — gotowe do wpisania własnego budżetu.');
      await reload();
    });

    if ($('activeProfileBtn')) {
      $('activeProfileBtn').addEventListener('click', () => openPinModal(false));
    }
    if ($('pinLockCloseBtn')) {
      $('pinLockCloseBtn').addEventListener('click', () => $('pinLockModal').classList.add('hidden'));
    }
    if ($('pinLockForm')) {
      $('pinLockForm').addEventListener('submit', async e => {
        e.preventDefault();
        const pin = $('pinLockInput').value.trim();
        if (!pin) return;
        try {
          await api('/api/auth/login', { method: 'POST', body: { pin } });
          $('pinLockModal').classList.add('hidden');
          toast('Odblokowano.');
          await reload();
        } catch (err) { toast(err.message, 'err'); }
      });
    }
    if ($('setCoupleModeChk')) {
      $('setCoupleModeChk').addEventListener('change', async e => {
        await api('/api/meta-settings', { method: 'PUT', body: { couple_mode: e.target.checked } });
        await reload();
      });
    }
    if ($('setLanPinChk')) {
      $('setLanPinChk').addEventListener('change', async e => {
        await api('/api/meta-settings', { method: 'PUT', body: { lan_pin_required: e.target.checked } });
        await reload();
      });
    }
    if ($('addUserForm')) {
      $('addUserForm').addEventListener('submit', async e => {
        e.preventDefault();
        await api('/api/users', {
          method: 'POST',
          body: {
            name: $('newUserName').value.trim(),
            pin: $('newUserPin').value.trim() || undefined,
            color: $('newUserColor').value
          }
        });
        $('newUserName').value = ''; $('newUserPin').value = '';
        toast('Zapisano profil.');
        await reload();
        renderSettingsModal();
      });
    }
    if ($('setLimitsForm')) {
      $('setLimitsForm').addEventListener('submit', async e => {
        e.preventDefault();
        await api('/api/meta-settings', {
          method: 'PUT',
          body: {
            ike_limit: parseNum($('setIkeLimit').value) || 28260,
            ikze_limit: parseNum($('setIkzeLimit').value) || 11304,
            cushion_target_months: parseNum($('setCushionMonths').value) || 6,
            oki_limit: parseNum($('setOkiLimit').value) || 100000,
            oki_savings_limit: parseNum($('setOkiSavLimit').value) || 25000,
            oki_asset_tax_rate: parseNum($('setOkiTaxRate').value) || 0.85
          }
        });
        toast('Zapisano limity podatkowe i cel poduszki.');
        await reload();
      });
    }
    if ($('stratForm')) {
      $('stratForm').addEventListener('submit', async e => {
        e.preventDefault();
        const fwn = parseNum($('stratFwnPct').value) || 0;
        const med = parseNum($('stratMedPct').value) || 0;
        const lng = parseNum($('stratLongPct').value) || 0;
        await api('/api/meta-settings', {
          method: 'PUT',
          body: {
            strategy_manifest: $('stratManifest').value.trim(),
            strategy_horizon_fwn_pct: fwn,
            strategy_horizon_med_pct: med,
            strategy_horizon_long_pct: lng,
            strategy_tax_priority: $('stratTaxPriority').value
          }
        });
        toast('Zapisano plan i strategię.');
        await reload();
      });
    }
    if ($('stratApplyBtn')) {
      $('stratApplyBtn').addEventListener('click', () => {
        const st = data.strategy;
        if (!st) return;
        const w = st.recommendedWrapper || 'all';
        invDepositTargets = w === 'all' ? new Set(['standard', 'ike', 'ikze', 'oki']) : new Set([w]);
        invHorizonFilter = st.underweightedHorizon || 'all';
        activeTab = 'inwestycje';
        renderHeader();
        reload();
        toast('Zastosowano sugestię automatu w Inwestycjach.');
      });
    }
    if ($('openFwnPlanBtn')) {
      $('openFwnPlanBtn').addEventListener('click', () => {
        renderSettingsModal();
        document.querySelectorAll('#settingsSubTabs button').forEach(b => b.classList.toggle('active', b.dataset.sub === 'plans'));
        document.querySelectorAll('.set-panel').forEach(p => p.classList.toggle('hidden', p.id !== 'set-plans'));
        $('settingsModal').classList.remove('hidden');
      });
    }

    // Global floating tooltip for .help-tip (never clipped by overflow:hidden)
    const tipEl = document.createElement('div');
    tipEl.className = 'global-help-tooltip hidden';
    document.body.appendChild(tipEl);
    const showTip = (target) => {
      const txt = target && target.dataset ? target.dataset.tip : '';
      if (!txt) return;
      tipEl.textContent = txt;
      tipEl.classList.remove('hidden');
      const r = target.getBoundingClientRect();
      const tw = tipEl.offsetWidth;
      const th = tipEl.offsetHeight;
      const left = Math.max(8, Math.min(window.innerWidth - tw - 8, r.left + r.width / 2 - tw / 2));
      const top = r.top - th - 8 >= 8 ? (r.top - th - 8) : (r.bottom + 8);
      tipEl.style.left = `${left}px`;
      tipEl.style.top = `${top}px`;
    };
    const hideTip = () => tipEl.classList.add('hidden');
    document.addEventListener('mouseover', e => {
      const el = e.target.closest && e.target.closest('.help-tip[data-tip]');
      if (el) showTip(el);
    });
    document.addEventListener('mouseout', e => {
      const el = e.target.closest && e.target.closest('.help-tip[data-tip]');
      if (el) hideTip();
    });
  }

  // --- BOOT ---
  bindEvents();
  reload().catch(err => toast('Błąd ładowania danych: ' + err.message, 'err'));
})();
