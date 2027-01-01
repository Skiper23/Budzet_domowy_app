'use strict';

(function (global) {
  function evaluateMathExpr(raw) {
    if (raw === null || raw === undefined) return { error: 'empty' };
    let s = String(raw).trim()
      .replace(/zł|PLN|pln/g, '')
      .replace(/\u00A0|\s+/g, '')
      .replace(/,/g, '.')
      .replace(/[xX×]/g, '*')
      .replace(/÷/g, '/');
    if (!s) return { error: 'empty' };
    if (!/^[0-9+\-*/().]+$/.test(s)) return { error: 'Niedozwolony znak' };

    const isExpr = /[+\-*/()]/.test(s.replace(/^-/, ''));
    let multiplyInfo = null;
    const mulMatch = s.match(/^(\d+(?:\.\d+)?)\*(\d+(?:\.\d+)?)$/);
    if (mulMatch) {
      const a = Number(mulMatch[1]), b = Number(mulMatch[2]);
      if (Number.isInteger(a) && a >= 2 && a <= 999) {
        multiplyInfo = { qty: a, unitPrice: Math.round(b * 100) / 100 };
      } else if (Number.isInteger(b) && b >= 2 && b <= 999) {
        multiplyInfo = { qty: b, unitPrice: Math.round(a * 100) / 100 };
      }
    }

    let pos = 0;
    const peek = () => s[pos];
    const parseExpr = () => {
      let left = parseTerm();
      while (peek() === '+' || peek() === '-') {
        const op = s[pos++];
        const right = parseTerm();
        left = op === '+' ? left + right : left - right;
      }
      return left;
    };
    const parseTerm = () => {
      let left = parseFactor();
      while (peek() === '*' || peek() === '/') {
        const op = s[pos++];
        const right = parseFactor();
        if (op === '/') {
          if (right === 0) throw new Error('Dzielenie przez zero');
          left = left / right;
        } else {
          left = left * right;
        }
      }
      return left;
    };
    const parseFactor = () => {
      if (peek() === '+') { pos++; return parseFactor(); }
      if (peek() === '-') { pos++; return -parseFactor(); }
      if (peek() === '(') {
        pos++;
        const v = parseExpr();
        if (peek() !== ')') throw new Error('Brakuje nawiasu zamykającego');
        pos++;
        return v;
      }
      const start = pos;
      let dotSeen = false;
      while (pos < s.length && ((s[pos] >= '0' && s[pos] <= '9') || s[pos] === '.')) {
        if (s[pos] === '.') {
          if (dotSeen) throw new Error('Niepoprawna liczba');
          dotSeen = true;
        }
        pos++;
      }
      if (pos === start) throw new Error('Niepoprawne wyrażenie');
      const num = parseFloat(s.slice(start, pos));
      if (!Number.isFinite(num)) throw new Error('Niepoprawna liczba');
      return num;
    };

    try {
      const val = parseExpr();
      if (pos !== s.length || !Number.isFinite(val)) return { error: 'Niepoprawne wyrażenie' };
      return { value: Math.round(val * 100) / 100, isExpr, multiplyInfo };
    } catch (err) {
      return { error: err.message || 'Niepoprawne wyrażenie' };
    }
  }

  function flashSaved(el) {
    if (!el) return;
    el.classList.remove('saved-flash');
    void el.offsetWidth;
    el.classList.add('saved-flash');
    setTimeout(() => el.classList.remove('saved-flash'), 900);
  }

  const $ = (id) => document.getElementById(id);

  function fmtPln(val) {
    const num = Number(val || 0);
    const sign = num < 0 ? '-' : '';
    const fixed = Math.abs(num).toFixed(2);
    const [intPart, decPart] = fixed.split('.');
    const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '\u00A0');
    return `${sign}${grouped},${decPart}\u00A0zł`;
  }

  function fmtPct(val) {
    return Number(val || 0).toLocaleString('pl-PL', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + '%';
  }

  function parseNum(str) {
    const res = evaluateMathExpr(str);
    return res.error ? NaN : res.value;
  }

  function esc(str) {
    return String(str === null || str === undefined ? '' : str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function hexRgba(hex, a) {
    const c = (hex || '#64748b').replace('#', '');
    if (c.length !== 6) return `rgba(100,116,139,${a})`;
    const r = parseInt(c.slice(0, 2), 16);
    const g = parseInt(c.slice(2, 4), 16);
    const b = parseInt(c.slice(4, 6), 16);
    return `rgba(${r},${g},${b},${a})`;
  }

  function pillHtml(name, color) {
    return `<span class="pill">
      <span class="pill-dot" style="background:${color || '#64748b'};"></span>
      <span>${esc(name)}</span>
    </span>`;
  }

  function currentCalendarMonth() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }

  function shiftMonthKey(ym, delta) {
    const [yStr, mStr] = String(ym || currentCalendarMonth()).split('-');
    const d = new Date(Date.UTC(Number(yStr), Number(mStr) - 1 + delta, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  const WRAPPER_LABELS = {
    ike: 'IKE · 0%',
    ikze: 'IKZE · 0%',
    oki: 'OKI · 100k/25k',
    standard: 'Zwykłe'
  };

  function wrapperLabel(w) {
    return WRAPPER_LABELS[w] || 'Zwykłe';
  }

  function syncSegmented(selector, activeVal) {
    document.querySelectorAll(`${selector} button`).forEach(b => b.classList.toggle('active', b.dataset.val === activeVal));
  }

  function bindSegmented(selector, onChange) {
    document.querySelectorAll(`${selector} button`).forEach(btn => {
      btn.addEventListener('click', () => onChange(btn.dataset.val, btn));
    });
  }

  function computeRebalanceTrades(items, deposit = 0, mode = 'buy_only') {
    const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
    const safeDep = r2(Math.max(0, Number(deposit) || 0));
    const totCur = r2(items.reduce((s, g) => s + Number(g.current_value || 0), 0));
    const totW = r2(items.reduce((s, g) => s + Number(g.target_weight || 0), 0));
    const totAfter = r2(totCur + safeDep);
    const diffs = items.map(g => (totW > 0 ? totAfter * (Number(g.target_weight || 0) / totW) : 0) - Number(g.current_value || 0));
    const trades = new Array(items.length).fill(0);
    if (mode === 'full') {
      diffs.forEach((d, i) => { trades[i] = r2(d); });
      return trades;
    }
    if (safeDep <= 0 || !items.length) return trades;
    const pos = diffs.map((d, i) => ({ i, need: Math.max(0, d) })).filter(x => x.need > 0);
    const sumNeed = pos.reduce((s, x) => s + x.need, 0);
    if (sumNeed > 0) pos.forEach(p => { trades[p.i] = r2(safeDep * (p.need / sumNeed)); });
    else if (totW > 0) items.forEach((g, i) => { trades[i] = r2(safeDep * (Number(g.target_weight || 0) / totW)); });
    const res = r2(safeDep - r2(trades.reduce((s, v) => s + v, 0)));
    if (Math.abs(res) > 0) {
      let maxI = 0;
      for (let i = 1; i < trades.length; i++) if (trades[i] > trades[maxI]) maxI = i;
      trades[maxI] = r2(trades[maxI] + res);
    }
    return trades;
  }

  function defaultDateForMonth(month) {
    const now = new Date();
    const ymNow = currentCalendarMonth();
    if (month === ymNow) {
      return `${month}-${String(now.getDate()).padStart(2, '0')}`;
    }
    return `${month}-15`;
  }

  global.BudzetUtils = {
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
  };
})(window);
