'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  round2,
  prevMonthKey,
  quarterOfMonth,
  computeXirr,
  computeTwr,
  computeRebalanceTrades
} = require('../src/finance-math');

test('round2 rounds to 2 decimal places', () => {
  assert.equal(round2(10.125), 10.13);
  assert.equal(round2(10.124), 10.12);
  assert.equal(round2('123.456'), 123.46);
});

test('prevMonthKey and quarterOfMonth handle year boundaries', () => {
  assert.equal(prevMonthKey('2026-01'), '2025-12');
  assert.equal(prevMonthKey('2026-12'), '2026-11');
  assert.equal(quarterOfMonth('2026-03'), '2026-Q1');
  assert.equal(quarterOfMonth('2026-10'), '2026-Q4');
});

test('computeXirr calculates annualized return for simple 1-year cashflow', () => {
  const xirr = computeXirr([
    { date: new Date('2025-01-01'), amount: -1000 },
    { date: new Date('2026-01-01'), amount: 1100 }
  ]);
  assert.ok(xirr !== null);
  assert.ok(Math.abs(xirr - 10) < 0.2, `Expected ~10%, got ${xirr}`);
});

test('computeTwr chains sub-period Modified Dietz returns', () => {
  const res = computeTwr([
    { month: '2026-01', total_value: 1000, total_contributed: 1000 },
    { month: '2026-02', total_value: 1100, total_contributed: 1000 }, // +10%
    { month: '2026-03', total_value: 2310, total_contributed: 2000 }  // +1000 contrib -> ~+10% on 1600? Wait: (2310-1100-1000)/(1100+500)=210/1600=13.125%
  ]);
  assert.ok(res.twrPct !== null);
  assert.ok(res.twrPct > 20, `Expected >20%, got ${res.twrPct}`);
  assert.ok(res.annualizedTwrPct !== null);
});

test('computeRebalanceTrades allocates buy_only deposits to eligible assets and sums to deposit', () => {
  const items = [
    { current_value: 8000, target_weight: 50, wrapper: 'standard' },
    { current_value: 1000, target_weight: 50, wrapper: 'ike' }
  ];
  const trades = computeRebalanceTrades(items, 1000, 'buy_only', it => it.wrapper === 'ike');
  assert.equal(trades[0], 0);
  assert.equal(trades[1], 1000);
});
