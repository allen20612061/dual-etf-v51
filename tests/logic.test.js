'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../logic.js');

// Build a scored object with a given complete total (premium fine).
function scored(total, extra) {
  return {
    complete: true, total, rawTotal: total, minTotal: total, maxTotal: total,
    minRounded: total, maxRounded: total, missing: [],
    buyBlocked: false, blockReason: null, premiumPct: 0,
    crosses: (t) => total < t && total >= t,
    ...(extra || {})
  };
}
const noQuota = { regularUsed: 0, panicUsed: 0 };

test('69 分無操作、70 分常規、89 分僅常規、90 分常規+恐慌、100 分常規+恐慌', () => {
  assert.equal(L.decideAdd('0050', scored(69), noQuota).action, 'none');
  let d = L.decideAdd('0050', scored(70), noQuota);
  assert.equal(d.action, 'regular'); assert.equal(d.regularAmount, 40000); assert.equal(d.color, 'orange');
  d = L.decideAdd('0050', scored(89), noQuota);
  assert.equal(d.action, 'regular'); assert.equal(d.panicAmount, 0);
  d = L.decideAdd('0050', scored(90), noQuota);
  assert.equal(d.action, 'regular+panic');
  assert.equal(d.regularAmount, 40000); assert.equal(d.panicAmount, 120000);
  assert.equal(d.totalAmount, 160000); assert.equal(d.color, 'green');
  d = L.decideAdd('00981A', scored(100), noQuota);
  assert.equal(d.action, 'regular+panic');
  assert.equal(d.regularAmount, 20000); assert.equal(d.panicAmount, 30000);
});

test('常規次數已滿：70 分無操作，但 90 分仍可恐慌加碼', () => {
  const q = { regularUsed: 2, panicUsed: 0 };
  assert.equal(L.decideAdd('0050', scored(70), q).action, 'none');
  const d = L.decideAdd('0050', scored(95), q);
  assert.equal(d.action, 'panic'); assert.equal(d.panicAmount, 120000); assert.equal(d.regularAmount, 0);
  const q2 = { regularUsed: 0, panicUsed: 2 };
  assert.equal(L.decideAdd('0050', scored(95), q2).action, 'regular');
});

test('溢價超過 1% 或無可靠 iNAV 時暫緩買入（紅色）', () => {
  const input = {
    closes: Array.from({length: 80}, (_, i) => 100 - i * 0.5),
    highs: Array.from({length: 80}, () => 110),
    lows: Array.from({length: 80}, () => 50),
    price: 60, prevClose: 61, estVolume: 3000,
    priorVolumes: Array(20).fill(1000), vix: 55,
    iNav: 59, iNavReliable: true   // premium = +1.69%
  };
  const s = L.scoreETF(input);
  assert.ok(s.premiumPct > 1);
  assert.equal(s.buyBlocked, true);
  const d = L.decideAdd('0050', s, noQuota);
  assert.equal(d.action, 'blocked'); assert.equal(d.color, 'red');

  const s2 = L.scoreETF({ ...input, iNav: null, iNavReliable: false });
  assert.equal(s2.buyBlocked, true);
  assert.equal(L.decideAdd('0050', s2, noQuota).action, 'blocked');
});

test('兩檔分數不同，各自獨立判斷', () => {
  const a = L.decideAdd('0050', scored(92), noQuota);
  const b = L.decideAdd('00981A', scored(55), noQuota);
  assert.equal(a.action, 'regular+panic');
  assert.equal(b.action, 'none');
  assert.equal(b.totalAmount, 0);
});

test('評分表原始精度：回撤與 VIX 乘 4/3、量比除以 3，總分才四捨五入', () => {
  // drawdown 20% -> raw 15 * 4/3 = 20; vix 50 -> 20; volume ratio 4 -> 15/3 = 5
  const s = L.scoreETF({
    closes: Array.from({length: 80}, (_, i) => 200 - i), // falling: RSI low
    highs: [...Array(59).fill(100), 100], lows: Array(60).fill(70),
    price: 80, prevClose: 81, estVolume: 4000,
    priorVolumes: Array(20).fill(1000), vix: 50, iNav: 80.5, iNavReliable: true
  });
  assert.equal(s.components.drawdown.score, 20);
  assert.equal(s.components.vix.score, 20);
  assert.equal(s.components.volume.score, 5);
  assert.equal(s.components.premium.score, 10); // -0.62% <= -0.5
  assert.ok(Number.isInteger(s.total));
  // flat/up day: volume score is 0 by rule
  const up = L.scoreETF({
    closes: Array(80).fill(100), highs: Array(60).fill(100), lows: Array(60).fill(90),
    price: 100, prevClose: 99, estVolume: 99999,
    priorVolumes: Array(20).fill(1000), vix: 10, iNav: 100, iNavReliable: true
  });
  assert.equal(up.components.volume.score, 0);
  assert.equal(up.components.volume.missing, false);
});

test('資料缺失給分數區間，跨越 70 或 90 門檻時暫緩，不以 0 分充數', () => {
  // Missing VIX (max 20): known sum engineered so range crosses 70.
  const base = {
    closes: Array.from({length: 80}, (_, i) => 100 - i * 0.4),
    highs: Array(60).fill(105), lows: Array(60).fill(60),
    price: 70, prevClose: 71, estVolume: 2000,
    priorVolumes: Array(20).fill(1000), vix: null, iNav: 70.2, iNavReliable: true
  };
  const s = L.scoreETF(base);
  assert.equal(s.complete, false);
  assert.ok(s.missing.includes('vix'));
  assert.ok(Math.abs((s.maxTotal - s.minTotal) - 20) < 1e-9);
  assert.equal(s.total, null);
  if (s.crosses(70) || s.crosses(90)) {
    assert.equal(L.decideAdd('0050', s, noQuota).action, 'paused');
  }
  // Explicit crossing objects for both thresholds
  const cross70 = { ...scored(0), complete: false, total: null, missing: ['vix'],
    minTotal: 62, maxTotal: 82, minRounded: 62, maxRounded: 82,
    crosses: (t) => 62 < t && 82 >= t };
  assert.equal(L.decideAdd('0050', cross70, noQuota).action, 'paused');
  const cross90 = { ...cross70, minTotal: 84, maxTotal: 100, minRounded: 84, maxRounded: 100,
    crosses: (t) => 84 < t && 100 >= t };
  assert.equal(L.decideAdd('0050', cross90, noQuota).action, 'paused');
  // Range entirely below 70: safely none
  const below = { ...cross70, minTotal: 30, maxTotal: 50, minRounded: 30, maxRounded: 50,
    crosses: (t) => 30 < t && 50 >= t };
  assert.equal(L.decideAdd('0050', below, noQuota).action, 'none');
});

function bearState(score) {
  const st = L.emptyState();
  L.processCloseSignal(st, { date: '2026-01-05', direction: 1, score0050: 50,
    holdingsShares: { '0050': 1000, '00981A': 2000 } });
  return st;
}

test('Supertrend 多翻空且 0050<70：0050 減 30%、00981A 減 60%，不重複減碼', () => {
  const st = bearState();
  const r = L.processCloseSignal(st, { date: '2026-01-06', direction: -1, score0050: 65,
    holdingsShares: { '0050': 1000, '00981A': 2000 } });
  const red = r.actions.filter(a => a.type === 'reduce');
  assert.equal(red.length, 2);
  assert.equal(red.find(a => a.symbol === '0050').suggestedShares, 300);
  assert.equal(red.find(a => a.symbol === '00981A').suggestedShares, 1200);
  assert.equal(red[0].execute, 'nextTradingDay');
  // Continuing bear: no repeat reduction
  const r2 = L.processCloseSignal(st, { date: '2026-01-07', direction: -1, score0050: 40,
    holdingsShares: { '0050': 700, '00981A': 800 } });
  assert.equal(r2.actions.filter(a => a.type === 'reduce').length, 0);
});

test('Supertrend 多翻空但 0050>=70：本輪免減碼且不追溯', () => {
  const st = bearState();
  const r = L.processCloseSignal(st, { date: '2026-01-06', direction: -1, score0050: 70,
    holdingsShares: { '0050': 1000, '00981A': 2000 } });
  assert.equal(r.actions[0].type, 'exempt');
  const r2 = L.processCloseSignal(st, { date: '2026-01-07', direction: -1, score0050: 30,
    holdingsShares: { '0050': 1000, '00981A': 2000 } });
  assert.equal(r2.actions.length, 0); // no retroactive reduction
  const r3 = L.processCloseSignal(st, { date: '2026-01-08', direction: 1, score0050: 30 });
  assert.equal(r3.actions.filter(a => a.type === 'buyback').length, 0);
});

test('空頭提前回補：0050>=90 只回補 0050、每輪一次、上限 50% 且不超過自身剩餘', () => {
  const st = bearState();
  L.processCloseSignal(st, { date: '2026-01-06', direction: -1, score0050: 60,
    holdingsShares: { '0050': 1000, '00981A': 2000 } });
  L.recordReduceProceeds(st, '0050', 30000);
  L.recordReduceProceeds(st, '00981A', 90000); // combined 120000, 50% = 60000, own remaining 30000
  const r = L.processCloseSignal(st, { date: '2026-01-07', direction: -1, score0050: 90 });
  const eb = r.actions.filter(a => a.type === 'earlyBuyback');
  assert.equal(eb.length, 1);
  assert.equal(eb[0].symbol, '0050');
  assert.equal(eb[0].amount, 30000); // capped by own remaining
  const r2 = L.processCloseSignal(st, { date: '2026-01-08', direction: -1, score0050: 99 });
  assert.equal(r2.actions.filter(a => a.type === 'earlyBuyback').length, 0); // once per cycle
});

test('空翻多：兩檔剩餘減碼款全數回補原標的', () => {
  const st = bearState();
  L.processCloseSignal(st, { date: '2026-01-06', direction: -1, score0050: 60,
    holdingsShares: { '0050': 1000, '00981A': 2000 } });
  L.recordReduceProceeds(st, '0050', 100000);
  L.recordReduceProceeds(st, '00981A', 60000);
  // early buyback takes min(50%*160000=80000, 100000) = 80000
  const eb = L.processCloseSignal(st, { date: '2026-01-07', direction: -1, score0050: 92 });
  assert.equal(eb.actions[0].amount, 80000);
  const r = L.processCloseSignal(st, { date: '2026-01-08', direction: 1, score0050: 92 });
  const bb = r.actions.filter(a => a.type === 'buyback');
  assert.equal(bb.find(a => a.symbol === '0050').amount, 20000);
  assert.equal(bb.find(a => a.symbol === '00981A').amount, 60000);
  assert.equal(st.supertrend.remainingReduce['0050'], 0);
});

test('部分成交追蹤剩餘額度，且同一計畫只計次一次', () => {
  const st = L.emptyState();
  st.cash = 500000; st.pools.regular = 500000;
  L.createPlan(st, { id: 'p1', symbol: '0050', kind: 'regular', date: '2026-01-10', targetAmount: 40000 });
  const settings = { feeRate: 0, minFee: 0 };
  let r = L.applyTrade(st, { id: 't1', date: '2026-01-10', symbol: '0050', side: 'buy',
    shares: 100, price: 100, pool: 'regular', planId: 'p1' }, settings);
  assert.equal(r.ok, true);
  assert.equal(st.plans.p1.status, 'partial');
  assert.equal(L.planRemaining(st.plans.p1), 30000);
  assert.equal(L.quotaUsed(st, '0050', '2026-01').regularUsed, 1);
  r = L.applyTrade(st, { id: 't2', date: '2026-01-11', symbol: '0050', side: 'buy',
    shares: 300, price: 100, pool: 'regular', planId: 'p1' }, settings);
  assert.equal(r.ok, true);
  assert.equal(st.plans.p1.status, 'done');
  assert.equal(L.planRemaining(st.plans.p1), 0);
  assert.equal(L.quotaUsed(st, '0050', '2026-01').regularUsed, 1); // still one use
  assert.equal(st.holdings['0050'].shares, 400);
  assert.equal(st.holdings['0050'].avgCost, 100);
});

test('重複成交紀錄防護：相同 id 不重複入帳', () => {
  const st = L.emptyState();
  st.cash = 100000; st.pools.reserve = 100000;
  const trade = { id: 'dup1', date: '2026-01-10', symbol: '00981A', side: 'buy',
    shares: 100, price: 20, pool: 'reserve' };
  assert.equal(L.applyTrade(st, trade, { feeRate: 0 }).ok, true);
  const cashAfter = st.cash;
  const r = L.applyTrade(st, trade, { feeRate: 0 });
  assert.equal(r.ok, false); assert.equal(r.duplicate, true);
  assert.equal(st.cash, cashAfter);
  assert.equal(st.trades.length, 1);
});

test('含手續費整數股數（含零股）與最低手續費', () => {
  const s = L.sharesForAmount(40000, 97.3, { feeRate: 0.001425, minFee: 0 });
  assert.ok(s.total <= 40000);
  assert.ok(L.buyCost(s.shares + 1, 97.3, { feeRate: 0.001425 }).total > 40000);
  const s2 = L.sharesForAmount(1000, 10, { feeRate: 0.001425, minFee: 20 });
  assert.ok(s2.total <= 1000);
  assert.equal(s2.fee, 20);
});

test('Wilder RSI 與 Supertrend 序列基本性質', () => {
  const up = Array.from({length: 40}, (_, i) => 100 + i);
  assert.equal(L.rsiWilder(up), 100);
  const down = Array.from({length: 40}, (_, i) => 200 - i);
  assert.equal(L.rsiWilder(down), 0);
  const bars = Array.from({length: 60}, (_, i) => {
    const c = i < 30 ? 100 + i : 130 - (i - 29) * 2;
    return { date: `2026-01-${String(i + 1).padStart(2, '0')}`, open: c, high: c + 1, low: c - 1, close: c };
  });
  const series = L.supertrendSeries(bars);
  assert.equal(series.length, 60);
  assert.ok(series.some(x => x.flipped && x.direction === -1));
});

test('分割接續調整與預估全日量公式', () => {
  const bars = [
    { date: '2026-01-01', open: 400, high: 404, low: 396, close: 400, volume: 1000 },
    { date: '2026-01-02', open: 100, high: 101, low: 99, close: 100, volume: 4000 }
  ];
  const adj = L.adjustSplits(bars);
  assert.equal(adj.adjustments.length, 1);
  assert.equal(adj.bars[0].close, 100);
  assert.equal(adj.bars[0].volume, 4000);
  const est = L.estimateFullDayVolume(1350, 11 * 60 + 15); // 135 min elapsed
  assert.equal(est.volume, 2700);
  assert.equal(L.estimateFullDayVolume(5000, 14 * 60).volume, 5000);
});
