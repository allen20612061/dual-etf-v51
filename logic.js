/*
 * 雙 ETF 投資紀律 V5.1 — core logic (no DOM, no network)
 * UMD: works in browser (window.ETFLogic) and Node (module.exports).
 * All money in TWD. Prices in TWD/share. Scores keep raw precision;
 * only the total is rounded to an integer.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ETFLogic = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SYMBOLS = ['0050', '00981A'];

  const DEFAULT_SETTINGS = {
    feeRate: 0.001425,          // 0.1425%
    minFee: 0,                  // TWD, user editable
    sellTaxRate: 0,             // not in spec; default 0, editable
    proxyBaseUrl: '',
    manualSplit: { '0050': '', '00981A': '' }, // e.g. "2025-06-18:4" date:factor
    amounts: {
      '0050':  { dca: 80000, regular: 40000, panic: 120000 },
      '00981A':{ dca: 40000, regular: 20000, panic: 30000 }
    },
    limits: { regularPerMonth: 2, panicPerMonth: 2 },
    dcaDay: 6,
    thresholds: { regular: 70, panic: 90 },
    premiumBlockPct: 1.0,
    supertrend: { atrLength: 10, factor: 3 },
    reducePct: { '0050': 0.30, '00981A': 0.60 },
    earlyBuybackCapPct: 0.50,
    scoring: {
      // [upperBoundInclusive, score] — first matching bound, low to high
      rsi:      [[25,25],[30,23],[35,20],[40,17],[45,14],[50,11],[55,8],[60,5],[70,2],[Infinity,0]],
      position: [[10,20],[20,18],[30,16],[40,14],[50,12],[60,9],[70,6],[80,4],[90,2],[100,0]],
      premium:  [[-0.5,10],[-0.2,9],[0.1,8],[0.3,6],[0.5,4],[1.0,1],[Infinity,0]],
      // [lowerBoundInclusive, rawScore] — highest matching tier, then multiplier
      drawdown: { multiplier: 4/3, tiers: [[0,0],[1,2],[3,4],[5,6],[7,8],[10,10],[12,12],[15,14],[20,15]] },
      vix:      { multiplier: 4/3, tiers: [[0,0],[20,3],[25,5],[30,7],[35,9],[38,11],[42,13],[45,14],[50,15]] },
      volume:   { multiplier: 1/3, tiers: [[0,0],[1,2],[1.25,4],[1.5,7],[2,10],[2.5,12],[3,14],[4,15]] }
    }
  };

  const COMPONENT_MAX = { rsi: 25, position: 20, drawdown: 20, vix: 20, volume: 5, premium: 10 };
  const POOL_KEYS = ['dca','regular','panic','reserve','reduce0050','reduce00981A'];
  const POOL_LABELS = {
    dca: '定期定額池', regular: '常規加碼池', panic: '恐慌加碼池',
    reserve: '預備資金池', reduce0050: '0050 減碼待回補池', reduce00981A: '00981A 減碼待回補池'
  };

  function isNum(x) { return typeof x === 'number' && Number.isFinite(x); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function mergeSettings(user) {
    const s = clone(DEFAULT_SETTINGS);
    if (!user || typeof user !== 'object') return s;
    // Infinity does not survive JSON; restore open-ended tiers after merge.
    const deep = (dst, src) => {
      for (const k of Object.keys(src || {})) {
        if (src[k] && typeof src[k] === 'object' && !Array.isArray(src[k]) &&
            dst[k] && typeof dst[k] === 'object' && !Array.isArray(dst[k])) deep(dst[k], src[k]);
        else if (src[k] !== undefined) dst[k] = src[k];
      }
    };
    deep(s, user);
    for (const key of ['rsi','premium']) {
      const t = s.scoring[key];
      if (Array.isArray(t) && t.length && (t[t.length-1][0] === null)) t[t.length-1][0] = Infinity;
    }
    return s;
  }

  /* ---------- scoring primitives ---------- */
  function scoreByUpper(value, table) {
    if (!isNum(value)) return null;
    const rows = [...table].sort((a,b) => a[0]-b[0]);
    for (const [bound, score] of rows) if (value <= bound) return score;
    return rows.length ? rows[rows.length-1][1] : null;
  }
  function scoreByLower(value, cfg) {
    if (!isNum(value)) return null;
    let raw = null;
    for (const [bound, score] of [...cfg.tiers].sort((a,b)=>a[0]-b[0]))
      if (value >= bound) raw = score;
    return raw === null ? null : raw * cfg.multiplier;
  }

  // Wilder RSI. closes: chronological. Returns null if < period+1 closes.
  function rsiWilder(closes, period) {
    period = period || 14;
    const c = (closes || []).filter(isNum);
    if (c.length < period + 1) return null;
    let gain = 0, loss = 0;
    for (let i = 1; i <= period; i++) {
      const d = c[i] - c[i-1];
      if (d > 0) gain += d; else loss -= d;
    }
    gain /= period; loss /= period;
    for (let i = period + 1; i < c.length; i++) {
      const d = c[i] - c[i-1];
      gain = (gain * (period - 1) + Math.max(d, 0)) / period;
      loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
    }
    if (loss === 0 && gain === 0) return 50;
    if (loss === 0) return 100;
    return 100 - 100 / (1 + gain / loss);
  }

  function pricePositionPct(price, highs, lows, days) {
    days = days || 20;
    if (!isNum(price) || !highs || !lows) return null;
    const h = highs.slice(-days).filter(isNum), l = lows.slice(-days).filter(isNum);
    if (h.length < days || l.length < days) return null;
    const hi = Math.max(...h), lo = Math.min(...l);
    if (hi === lo) return 50;
    return (price - lo) / (hi - lo) * 100;
  }
  function drawdownPct(price, highs, days) {
    days = days || 60;
    if (!isNum(price) || !highs) return null;
    const h = highs.slice(-days).filter(isNum);
    if (h.length < days) return null;
    const hi = Math.max(...h);
    if (!(hi > 0)) return null;
    return (hi - price) / hi * 100;
  }
  function premiumPct(price, iNav) {
    if (!isNum(price) || !isNum(iNav) || iNav <= 0) return null;
    return (price - iNav) / iNav * 100;
  }

  /*
   * Score one ETF.
   * input: {
   *   closes, highs, lows  // chronological history INCLUDING today's bar
   *                        // (today high/low/close appended by caller)
   *   price, prevClose,
   *   estVolume,           // estimated full-day volume (shares)
   *   priorVolumes,        // prior complete trading days' volumes (shares)
   *   vix, iNav, iNavReliable (bool: synchronous/reliable iNAV present)
   * }
   * Missing components are NEVER zero-filled: they widen [min,max].
   */
  function scoreETF(input, settings) {
    const s = mergeSettings(settings);
    input = input || {};
    const comp = {};
    const put = (key, value, score) => {
      comp[key] = isNum(score)
        ? { value: isNum(value) ? value : null, score, min: score, max: score, missing: false }
        : { value: isNum(value) ? value : null, score: null, min: 0, max: COMPONENT_MAX[key], missing: true };
    };

    const rsi = rsiWilder(input.closes, 14);
    put('rsi', rsi, rsi === null ? null : scoreByUpper(rsi, s.scoring.rsi));

    const pos = pricePositionPct(input.price, input.highs, input.lows, 20);
    put('position', pos, pos === null ? null : scoreByUpper(pos, s.scoring.position));

    const dd = drawdownPct(input.price, input.highs, 60);
    put('drawdown', dd, dd === null ? null : scoreByLower(dd, s.scoring.drawdown));

    put('vix', input.vix, isNum(input.vix) ? scoreByLower(input.vix, s.scoring.vix) : null);

    // Down-day volume. Flat/up day => 0 by rule (known, not missing).
    let volRatio = null, volScore = null;
    const prior = (input.priorVolumes || []).filter(isNum).slice(-20);
    if (isNum(input.price) && isNum(input.prevClose) && input.price >= input.prevClose) {
      volScore = 0;
      if (isNum(input.estVolume) && prior.length === 20)
        volRatio = input.estVolume / (prior.reduce((a,b)=>a+b,0) / 20);
    } else if (isNum(input.estVolume) && prior.length === 20 && isNum(input.price) && isNum(input.prevClose)) {
      const avg = prior.reduce((a,b)=>a+b,0) / 20;
      if (avg > 0) { volRatio = input.estVolume / avg; volScore = scoreByLower(volRatio, s.scoring.volume); }
    }
    put('volume', volRatio, volScore);

    const prem = premiumPct(input.price, input.iNav);
    const premReliable = input.iNavReliable === true && prem !== null;
    put('premium', prem, premReliable ? scoreByUpper(prem, s.scoring.premium) : null);

    let min = 0, max = 0, known = 0, missing = [];
    for (const k of Object.keys(COMPONENT_MAX)) {
      min += comp[k].min; max += comp[k].max;
      if (comp[k].missing) missing.push(k); else known += comp[k].score;
    }
    const complete = missing.length === 0;
    const total = complete ? Math.round(known) : null;
    const buyBlocked = !premReliable || (prem !== null && prem > s.premiumBlockPct);
    const blockReason = !premReliable
      ? '無可靠同步 iNAV，暫緩買入'
      : (prem > s.premiumBlockPct ? `溢價 ${prem.toFixed(2)}% 超過 ${s.premiumBlockPct}%，暫緩買入` : null);

    return {
      components: comp, missing, complete,
      rawTotal: complete ? known : null, total,
      minTotal: min, maxTotal: max,
      minRounded: Math.round(min), maxRounded: Math.round(max),
      premiumPct: prem, premiumReliable: premReliable,
      buyBlocked, blockReason,
      crosses: (t) => min < t && max >= t
    };
  }

  /* ---------- add decision ---------- */
  /*
   * quotas: { regularUsed, panicUsed } counts of distinct plans with fills this month.
   * Returns action: 'none'|'regular'|'panic'|'regular+panic'|'paused'|'blocked'
   */
  function decideAdd(symbol, scored, quotas, settings) {
    const s = mergeSettings(settings);
    quotas = quotas || { regularUsed: 0, panicUsed: 0 };
    const amt = s.amounts[symbol];
    const regLeft = Math.max(0, s.limits.regularPerMonth - (quotas.regularUsed || 0));
    const panicLeft = Math.max(0, s.limits.panicPerMonth - (quotas.panicUsed || 0));
    const base = { symbol, regularLeft: regLeft, panicLeft,
                   regularAmount: 0, panicAmount: 0, totalAmount: 0, reasons: [] };

    if (scored.buyBlocked)
      return { ...base, action: 'blocked', color: 'red', reasons: [scored.blockReason] };

    if (!scored.complete) {
      if (scored.crosses(s.thresholds.regular) || scored.crosses(s.thresholds.panic))
        return { ...base, action: 'paused', color: 'red',
                 reasons: [`資料不足（缺 ${scored.missing.join('、')}），分數區間 ${scored.minRounded}–${scored.maxRounded} 跨越門檻，暫緩操作`] };
      // Range entirely below 70 => safely no action; entirely >=90 handled below via min.
      if (scored.max < s.thresholds.regular)
        return { ...base, action: 'none', color: 'grey', reasons: ['分數區間上限仍低於 70，無須操作'] };
      if (scored.min < s.thresholds.panic)
        return { ...base, action: 'paused', color: 'red',
                 reasons: ['資料不足且分數區間未確定落點，暫緩操作'] };
      // min >= 90: panic tier is certain even with missing data.
    }

    const score = scored.complete ? scored.total : scored.minRounded;
    let regularAmount = 0, panicAmount = 0;
    if (score >= s.thresholds.regular && regLeft > 0) regularAmount = amt.regular;
    if (score >= s.thresholds.panic && panicLeft > 0) panicAmount = amt.panic;
    const reasons = [];
    if (score >= s.thresholds.panic && panicLeft === 0) reasons.push('恐慌加碼本月次數已用完');
    if (score >= s.thresholds.regular && regLeft === 0) reasons.push('常規加碼本月次數已用完');
    const action = regularAmount && panicAmount ? 'regular+panic'
      : panicAmount ? 'panic' : regularAmount ? 'regular' : 'none';
    return { ...base, action, regularAmount, panicAmount,
             totalAmount: regularAmount + panicAmount,
             color: panicAmount ? 'green' : regularAmount ? 'orange' : 'grey',
             score, reasons };
  }

  /* ---------- fees / shares ---------- */
  function tradeFee(gross, settings) {
    const s = mergeSettings(settings);
    if (!(gross > 0)) return 0;
    return Math.max(s.minFee || 0, gross * s.feeRate);
  }
  function buyCost(shares, price, settings) {
    const gross = shares * price;
    const fee = tradeFee(gross, settings);
    return { shares, gross, fee, total: gross + fee };
  }
  function sellProceeds(shares, price, settings) {
    const s = mergeSettings(settings);
    const gross = shares * price;
    const fee = tradeFee(gross, settings);
    const tax = gross * (s.sellTaxRate || 0);
    return { shares, gross, fee, tax, net: gross - fee - tax };
  }
  // Max integer shares (odd lots allowed) whose total cost fits amount.
  function sharesForAmount(amount, price, settings) {
    if (!(amount > 0) || !(price > 0)) return { shares: 0, gross: 0, fee: 0, total: 0, leftover: amount || 0 };
    let shares = Math.floor(amount / price);
    while (shares > 0 && buyCost(shares, price, settings).total > amount) shares--;
    while (buyCost(shares + 1, price, settings).total <= amount) shares++;
    const c = buyCost(shares, price, settings);
    return { ...c, leftover: amount - c.total };
  }

  /* ---------- state, plans, fills ---------- */
  function emptyState() {
    return {
      cash: 0,
      holdings: { '0050': { shares: 0, avgCost: 0 }, '00981A': { shares: 0, avgCost: 0 } },
      pools: { dca: 0, regular: 0, panic: 0, reserve: 0, reduce0050: 0, reduce00981A: 0 },
      plans: {},   // planId -> {id,symbol,kind,month,targetAmount,filledAmount,status}
      trades: [],  // confirmed fills only
      supertrend: freshSupertrendState()
    };
  }
  function freshSupertrendState() {
    return {
      direction: null,          // 1 bull, -1 bear, null unknown
      cycleId: 0,
      reducedThisCycle: false,  // reduction scheduled/executed this bear cycle
      exemptThisCycle: false,
      earlyBuybackDone: false,
      remainingReduce: { '0050': 0, '00981A': 0 },
      totalNetReduceThisCycle: 0,
      lastFlipDate: null, lastProcessedDate: null,
      pending: []               // actions confirmed at close, execute next trading day
    };
  }
  function monthKey(dateStr) { return String(dateStr || '').slice(0, 7); }

  // Quota counts = distinct plans of that kind/symbol/month with at least one fill.
  function quotaUsed(state, symbol, month) {
    let regularUsed = 0, panicUsed = 0;
    for (const p of Object.values(state.plans || {})) {
      if (p.symbol !== symbol || p.month !== month || !(p.filledAmount > 0)) continue;
      if (p.kind === 'regular') regularUsed++;
      if (p.kind === 'panic') panicUsed++;
    }
    return { regularUsed, panicUsed };
  }
  function createPlan(state, plan) {
    if (state.plans[plan.id]) return { ok: false, duplicate: true, plan: state.plans[plan.id] };
    const p = { filledAmount: 0, status: 'open', ...plan, month: plan.month || monthKey(plan.date) };
    state.plans[p.id] = p;
    return { ok: true, plan: p };
  }
  function planRemaining(plan) { return Math.max(0, (plan.targetAmount || 0) - (plan.filledAmount || 0)); }

  /*
   * Apply a CONFIRMED fill. Only this mutates holdings/cash/pools/quotas.
   * trade: {id,date,symbol,side:'buy'|'sell',shares,price,pool,planId?,kind?,reason?,score?}
   * Duplicate trade.id is rejected without mutation.
   */
  function applyTrade(state, trade, settings) {
    if (!trade || !trade.id) return { ok: false, error: '缺少成交紀錄 id' };
    if ((state.trades || []).some(t => t.id === trade.id))
      return { ok: false, duplicate: true, error: '重複成交紀錄，已拒絕' };
    if (!SYMBOLS.includes(trade.symbol)) return { ok: false, error: '未知標的' };
    if (!(trade.shares > 0) || !(trade.price > 0)) return { ok: false, error: '股數或價格不正確' };
    const pool = trade.pool || 'reserve';
    if (!POOL_KEYS.includes(pool)) return { ok: false, error: '未知資金池' };
    const h = state.holdings[trade.symbol];
    let record;

    if (trade.side === 'buy') {
      const c = buyCost(trade.shares, trade.price, settings);
      if (c.total > state.cash + 1e-9) return { ok: false, error: '可用現金不足' };
      if (c.total > (state.pools[pool] || 0) + 1e-9) return { ok: false, error: `${POOL_LABELS[pool]}餘額不足` };
      const newShares = h.shares + trade.shares;
      h.avgCost = newShares > 0 ? (h.shares * h.avgCost + c.total) / newShares : 0;
      h.shares = newShares;
      state.cash -= c.total; state.pools[pool] -= c.total;
      record = { ...trade, gross: c.gross, fee: c.fee, total: c.total, status: 'filled' };
      if (trade.planId && state.plans[trade.planId]) {
        const p = state.plans[trade.planId];
        p.filledAmount = (p.filledAmount || 0) + c.total;
        p.status = planRemaining(p) <= 1 ? 'done' : 'partial';
        record.planRemaining = planRemaining(p);
      }
    } else if (trade.side === 'sell') {
      if (trade.shares > h.shares) return { ok: false, error: '持股股數不足' };
      const c = sellProceeds(trade.shares, trade.price, settings);
      h.shares -= trade.shares;
      if (h.shares === 0) h.avgCost = 0;
      state.cash += c.net; state.pools[pool] = (state.pools[pool] || 0) + c.net;
      record = { ...trade, gross: c.gross, fee: c.fee, tax: c.tax, total: c.net, status: 'filled' };
      if (trade.planId && state.plans[trade.planId]) {
        const p = state.plans[trade.planId];
        p.filledAmount = (p.filledAmount || 0) + c.net;
        p.status = planRemaining(p) <= 1 ? 'done' : 'partial';
        record.planRemaining = planRemaining(p);
      }
    } else return { ok: false, error: '未知買賣方向' };

    state.trades.push(record);
    return { ok: true, trade: record };
  }

  // Pre-buy checks without mutating.
  function checkBuy(state, symbol, amount, pool, price, scored, quotas, settings) {
    const problems = [];
    if (scored && scored.buyBlocked) problems.push(scored.blockReason);
    if (amount > state.cash) problems.push('可用現金不足');
    if (amount > (state.pools[pool] || 0)) problems.push(`${POOL_LABELS[pool]}餘額不足`);
    const plan = sharesForAmount(amount, price, settings);
    if (plan.shares === 0) problems.push('金額不足以買入 1 股（含手續費）');
    return { ok: problems.length === 0, problems, ...plan };
  }

  /* ---------- Supertrend ---------- */
  // bars chronological [{date,open,high,low,close}]
  function supertrendSeries(bars, settings) {
    const s = mergeSettings(settings);
    const len = s.supertrend.atrLength, factor = s.supertrend.factor;
    const out = [];
    let atr = null, finalUpper = null, finalLower = null, direction = 1;
    for (let i = 0; i < (bars || []).length; i++) {
      const b = bars[i], prev = bars[i-1];
      const tr = i === 0 ? b.high - b.low
        : Math.max(b.high - b.low, Math.abs(b.high - prev.close), Math.abs(b.low - prev.close));
      atr = atr === null ? tr : (atr * (len - 1) + tr) / len; // Wilder
      const hl2 = (b.high + b.low) / 2;
      const basicUpper = hl2 + factor * atr;
      const basicLower = hl2 - factor * atr;
      if (i === 0) { finalUpper = basicUpper; finalLower = basicLower; }
      else {
        finalUpper = (basicUpper < finalUpper || prev.close > finalUpper) ? basicUpper : finalUpper;
        finalLower = (basicLower > finalLower || prev.close < finalLower) ? basicLower : finalLower;
      }
      const prevDir = direction;
      if (i > 0) {
        if (direction === 1 && b.close < finalLower) direction = -1;
        else if (direction === -1 && b.close > finalUpper) direction = 1;
      } else direction = b.close >= hl2 ? 1 : -1;
      out.push({
        date: b.date, close: b.close, atr, hl2,
        upper: finalUpper, lower: finalLower,
        direction, line: direction === 1 ? finalLower : finalUpper,
        flipped: i > 0 && direction !== prevDir
      });
    }
    return out;
  }

  /*
   * Close-confirmed signal processing. Mutates state.supertrend and returns
   * actions to execute NEXT trading day. Call once per trading day close,
   * in date order. score0050 = closing total (rounded) or null if unknown.
   * holdingsShares: {'0050':n,'00981A':n} for suggested reduce shares.
   */
  function processCloseSignal(state, input, settings) {
    const s = mergeSettings(settings);
    const st = state.supertrend;
    const { date, direction, score0050 } = input;
    const actions = [];
    if (st.lastProcessedDate && date <= st.lastProcessedDate)
      return { actions, note: '此日期已處理，不重複計算' };
    const prev = st.direction;
    st.lastProcessedDate = date;

    if (prev === null) { st.direction = direction; return { actions, note: '建立初始趨勢方向' }; }

    if (prev === 1 && direction === -1) {           // bull -> bear
      st.direction = -1; st.cycleId++; st.lastFlipDate = date;
      st.earlyBuybackDone = false;
      st.totalNetReduceThisCycle = 0;
      if (score0050 !== null && score0050 !== undefined && score0050 >= s.thresholds.regular) {
        st.exemptThisCycle = true; st.reducedThisCycle = false;
        actions.push({ type: 'exempt', date, execute: 'nextTradingDay',
                       reason: `多翻空但 0050 收盤分數 ${score0050} ≥ 70，本輪免減碼且不追溯` });
      } else if (score0050 === null || score0050 === undefined) {
        // Unknown score: do not guess. Mark pending decision; caller must
        // supply the closing score before any reduction is advised.
        st.exemptThisCycle = false; st.reducedThisCycle = false;
        actions.push({ type: 'paused', date, execute: 'nextTradingDay',
                       reason: '多翻空但 0050 收盤分數未知，暫緩減碼判斷，請補齊資料' });
        st.awaitingScoreForCycle = st.cycleId;
      } else {
        st.exemptThisCycle = false; st.reducedThisCycle = true;
        for (const sym of SYMBOLS) {
          const shares = input.holdingsShares && input.holdingsShares[sym];
          actions.push({ type: 'reduce', symbol: sym, date, execute: 'nextTradingDay',
                         pct: s.reducePct[sym],
                         suggestedShares: isNum(shares) ? Math.floor(shares * s.reducePct[sym]) : null,
                         reason: `Supertrend 多翻空且 0050 收盤分數 ${score0050} < 70` });
        }
      }
      st.pending.push(...actions);
      return { actions };
    }

    if (prev === -1 && direction === 1) {           // bear -> bull
      st.direction = 1; st.lastFlipDate = date;
      for (const sym of SYMBOLS) {
        const amt = st.remainingReduce[sym] || 0;
        if (amt > 0) actions.push({ type: 'buyback', symbol: sym, date, execute: 'nextTradingDay',
                                    amount: amt, pool: sym === '0050' ? 'reduce0050' : 'reduce00981A',
                                    reason: 'Supertrend 空翻多，剩餘減碼款全數回補原標的' });
        st.remainingReduce[sym] = 0;
      }
      st.reducedThisCycle = false; st.exemptThisCycle = false; st.earlyBuybackDone = false;
      st.pending.push(...actions);
      return { actions };
    }

    // No flip.
    if (direction === -1 && st.awaitingScoreForCycle === st.cycleId &&
        score0050 !== null && score0050 !== undefined) {
      // Late-arriving closing score for the flip day decision is only valid
      // if caller replays that same close; here we treat it as resolution.
      delete st.awaitingScoreForCycle;
      if (score0050 >= s.thresholds.regular) {
        st.exemptThisCycle = true;
        actions.push({ type: 'exempt', date, execute: 'nextTradingDay', reason: '補齊分數後確認本輪免減碼' });
      } else {
        st.reducedThisCycle = true;
        for (const sym of SYMBOLS)
          actions.push({ type: 'reduce', symbol: sym, date, execute: 'nextTradingDay',
                         pct: s.reducePct[sym],
                         suggestedShares: input.holdingsShares && isNum(input.holdingsShares[sym])
                           ? Math.floor(input.holdingsShares[sym] * s.reducePct[sym]) : null,
                         reason: '補齊分數後確認減碼' });
      }
      st.pending.push(...actions);
      return { actions };
    }

    if (direction === -1 && st.reducedThisCycle && !st.exemptThisCycle &&
        !st.earlyBuybackDone && isNum(score0050) && score0050 >= s.thresholds.panic) {
      const cap = Math.min(
        st.totalNetReduceThisCycle * s.earlyBuybackCapPct,
        st.remainingReduce['0050'] || 0);
      if (cap > 0) {
        st.earlyBuybackDone = true;
        st.remainingReduce['0050'] -= cap;
        actions.push({ type: 'earlyBuyback', symbol: '0050', date, execute: 'nextTradingDay',
                       amount: cap, pool: 'reduce0050',
                       reason: `空頭期間 0050 收盤分數首次達 ${score0050} ≥ 90，提前回補（每輪限一次，上限為兩檔減碼淨款總和 50% 且不超過 0050 剩餘減碼款）` });
        st.pending.push(...actions);
      }
    }
    return { actions };
  }

  // Record actual net proceeds of a confirmed reduction sell.
  function recordReduceProceeds(state, symbol, netAmount) {
    const st = state.supertrend;
    st.remainingReduce[symbol] = (st.remainingReduce[symbol] || 0) + netAmount;
    st.totalNetReduceThisCycle += netAmount;
    return st.remainingReduce[symbol];
  }

  /* ---------- volume estimate & split continuity ---------- */
  // Trading session 09:00–13:30 = 270 minutes. nowMinutes = minutes since midnight (Taipei).
  function estimateFullDayVolume(volumeSoFar, nowMinutes) {
    if (!isNum(volumeSoFar)) return null;
    const open = 9 * 60, close = 13 * 60 + 30;
    if (nowMinutes >= close) return { volume: volumeSoFar, formula: '已收盤，使用實際成交量', elapsed: 270 };
    if (nowMinutes <= open) return null;
    const elapsed = Math.max(1, nowMinutes - open);
    return { volume: volumeSoFar * 270 / elapsed, elapsed,
             formula: `預估全日量 = 目前量 × 270 ÷ 已交易 ${elapsed} 分鐘（09:00–13:30 線性推估）` };
  }

  /*
   * Split continuity without dividend adjustment: an abrupt close ratio
   * (<0.6 or >1.7, impossible under ±10% daily limits) is treated as a
   * split/reverse-split; earlier OHLC are scaled by the ratio and earlier
   * volume divided by it. Returns {bars, adjustments:[{date,ratio}]}.
   */
  function adjustSplits(bars, manual) {
    const out = (bars || []).map(b => ({ ...b }));
    const adjustments = [];
    const applyBefore = (idx, ratio, date, note) => {
      for (let i = 0; i < idx; i++) {
        for (const k of ['open','high','low','close']) if (isNum(out[i][k])) out[i][k] *= ratio;
        if (isNum(out[i].volume)) out[i].volume = out[i].volume / ratio;
      }
      adjustments.push({ date, ratio, note });
    };
    if (manual && manual.date && manual.factor > 0) {
      const idx = out.findIndex(b => b.date >= manual.date);
      if (idx > 0) applyBefore(idx, 1 / manual.factor, manual.date, `手動分割接續：${manual.date} 起 1 股變 ${manual.factor} 股，之前價格 ×${(1/manual.factor).toFixed(4)}`);
      return { bars: out, adjustments };
    }
    for (let i = 1; i < out.length; i++) {
      if (!(out[i-1].close > 0) || !(out[i].close > 0)) continue;
      const ratio = out[i].close / out[i-1].close;
      if (ratio < 0.6 || ratio > 1.7)
        applyBefore(i, ratio, out[i].date, `偵測到價格跳變（比值 ${ratio.toFixed(3)}），視為分割接續調整之前日 K（不還原配息）`);
    }
    return { bars: out, adjustments };
  }

  function parseManualSplit(text) {
    const m = String(text || '').trim().match(/^(\d{4}-\d{2}-\d{2})\s*[:：]\s*([0-9.]+)$/);
    return m ? { date: m[1], factor: parseFloat(m[2]) } : null;
  }

  return {
    SYMBOLS, DEFAULT_SETTINGS, COMPONENT_MAX, POOL_KEYS, POOL_LABELS,
    mergeSettings, scoreByUpper, scoreByLower, rsiWilder,
    pricePositionPct, drawdownPct, premiumPct, scoreETF, decideAdd,
    tradeFee, buyCost, sellProceeds, sharesForAmount,
    emptyState, freshSupertrendState, monthKey, quotaUsed, createPlan,
    planRemaining, applyTrade, checkBuy,
    supertrendSeries, processCloseSignal, recordReduceProceeds,
    estimateFullDayVolume, adjustSplits, parseManualSplit, isNum
  };
});
