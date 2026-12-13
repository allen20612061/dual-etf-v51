'use strict';
/* 雙 ETF 投資紀律 V5.1 — app UI + data fetching. Core rules live in logic.js. */
const L = window.ETFLogic;
const $ = (s, el) => (el || document).querySelector(s);
const $$ = (s, el) => [...(el || document).querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = (n, d=0) => L.isNum(n) ? n.toLocaleString('zh-TW',{minimumFractionDigits:d,maximumFractionDigits:d}) : '—';
const fmt2 = (n) => fmt(n, 2);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now() + '-' + Math.random().toString(16).slice(2));

const DB_KEY = 'dual-etf-v51-v1';
function defaultDB() {
  return {
    settings: JSON.parse(JSON.stringify(L.DEFAULT_SETTINGS)),
    state: L.emptyState(),
    market: { quotes:{}, inav:{}, vix:null, taiex:null,
              history:{ '0050':[], '00981A':[], taiex:[] },
              historyMeta:{}, adjustments:{} },
    manual: { '0050':{}, '00981A':{}, vix:null, taiex:null, at:null },
    reconcile: { checks:{} }, lastReminder: {}, lastCalcAt: null, lastCalcNote: ''
  };
}
let DB;
try { DB = Object.assign(defaultDB(), JSON.parse(localStorage.getItem(DB_KEY) || '{}')); }
catch { DB = defaultDB(); }
DB.settings = L.mergeSettings(DB.settings);
if (!DB.state || !DB.state.holdings) DB.state = L.emptyState();
function save() { try { localStorage.setItem(DB_KEY, JSON.stringify(DB)); } catch(e){ banner('本機儲存失敗：' + e.message, true); } }
function settings() { return L.mergeSettings(DB.settings); }

function taipeiNow() {
  const parts = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit',
    hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false,weekday:'short'}).formatToParts(new Date());
  const p = {}; parts.forEach(x => p[x.type] = x.value);
  return { date:`${p.year}-${p.month}-${p.day}`, time:`${p.hour}:${p.minute}:${p.second}`,
           minutes:(+p.hour)*60+(+p.minute), weekday:p.weekday };
}
function banner(msg, warn) {
  const b = $('#banner'); b.textContent = msg;
  b.className = 'banner' + (warn ? ' warn' : '');
  clearTimeout(banner._t); banner._t = setTimeout(() => b.classList.add('hidden'), 7000);
}
function logFetch(msg) {
  const el = $('#fetch-log');
  el.textContent += (el.textContent ? '\n' : '') + msg;
  el.scrollTop = el.scrollHeight;
}

/* ---------------- data fetching (direct, then user proxy) ---------------- */
async function fetchRaw(url, asText) {
  const proxy = (settings().proxyBaseUrl || '').trim().replace(/\/+$/,'');
  const attempts = [url];
  if (proxy) attempts.push(proxy + '/?url=' + encodeURIComponent(url));
  let lastErr;
  for (const u of attempts) {
    try {
      const r = await fetch(u, { cache:'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return asText === 'buffer' ? await r.arrayBuffer() : await r.text();
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('fetch failed');
}
const num = (v) => {
  if (v === null || v === undefined) return null;
  const n = parseFloat(String(v).replace(/,/g,'').replace(/%/g,'').trim());
  return Number.isFinite(n) ? n : null;
};
function rocToISO(s) {
  const m = String(s||'').trim().match(/^(\d{2,3})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (m) return `${+m[1]+1911}-${m[2].padStart(2,'0')}-${m[3].padStart(2,'0')}`;
  const m2 = String(s||'').trim().match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m2) return `${m2[1]}-${m2[2]}-${m2[3]}`;
  const m3 = String(s||'').trim().match(/^(\d{3})(\d{2})(\d{2})$/);
  if (m3) return `${+m3[1]+1911}-${m3[2]}-${m3[3]}`;
  return String(s||'').slice(0,10);
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function fetchRealtime() {
  const url = 'https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=tse_0050.tw|tse_00981A.tw|tse_t00.tw&json=1&delay=0';
  const text = await fetchRaw(url);
  const json = JSON.parse(text);
  const rows = json.msgArray || [];
  if (!rows.length) throw new Error('MIS 回傳無資料');
  for (const r of rows) {
    const code = r.c;
    const q = {
      code, name: r.n || code,
      price: num(r.z), open: num(r.o), high: num(r.h), low: num(r.l), prevClose: num(r.y),
      // MIS v = cumulative volume in lots (張); convert to shares and label the assumption.
      volumeShares: num(r.v) === null ? null : num(r.v) * 1000,
      volumeNote: 'MIS v 欄位以「張」計，×1000 換算為股',
      date: rocToISO(r.d), time: r.t || '',
      source: 'TWSE MIS 即時行情', fetchedAt: new Date().toISOString()
    };
    if (code === 't00') DB.market.taiex = { ...q, code:'TAIEX', name:'台灣加權指數' };
    else if (L.SYMBOLS.includes(code)) DB.market.quotes[code] = q;
  }
  save();
  logFetch(`✓ 即時行情（TWSE MIS）${rows.map(r=>r.c+' '+(r.d||'')+' '+(r.t||'')).join('；')}`);
}

async function fetchINav() {
  const text = await fetchRaw('https://mis.twse.com.tw/stock/data/all_etf.txt');
  const json = JSON.parse(text);
  const groups = json.a1 || [];
  let found = 0;
  for (const g of groups) for (const r of (g.msgArray || [])) {
    if (!L.SYMBOLS.includes(r.a)) continue;
    // a=代號 b=名稱 e=成交價 f=預估淨值(iNAV) g=預估折溢價% h=前日淨值 i=日期 j=時間
    DB.market.inav[r.a] = {
      value: num(r.f), priceInFile: num(r.e), premiumInFile: num(r.g), prevNav: num(r.h),
      date: rocToISO(r.i), time: r.j || '',
      source: 'TWSE MIS ETF 預估淨值揭露 (all_etf.txt)', fetchedAt: new Date().toISOString()
    };
    found++;
  }
  if (!found) throw new Error('all_etf.txt 中找不到 0050／00981A');
  save();
  logFetch(`✓ iNAV（TWSE MIS all_etf.txt）${L.SYMBOLS.map(s=>s+' '+(DB.market.inav[s]?.date||'')+' '+(DB.market.inav[s]?.time||'')).join('；')}`);
}

function parseStockDay(json) {
  const rows = json.data || json.aaData || [];
  const bars = [];
  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 7) continue;
    const bar = { date: rocToISO(r[0]), volume: num(r[1]), open: num(r[3]),
                  high: num(r[4]), low: num(r[5]), close: num(r[6]) };
    if (bar.date && L.isNum(bar.close)) bars.push(bar);
  }
  return bars;
}
function monthStamps(count) {
  const now = taipeiNow(); const [y,m] = now.date.split('-').map(Number);
  const out = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    out.push(`${d.getUTCFullYear()}${String(d.getUTCMonth()+1).padStart(2,'0')}01`);
  }
  return out;
}
async function fetchHistory(symbol) {
  const byDate = new Map((DB.market.history[symbol] || []).map(b => [b.date, b]));
  for (const stamp of monthStamps(14)) {
    const url = `https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY?date=${stamp}&stockNo=${symbol}&response=json`;
    try {
      const bars = parseStockDay(JSON.parse(await fetchRaw(url)));
      bars.forEach(b => byDate.set(b.date, b));
    } catch (e) { logFetch(`⚠ ${symbol} ${stamp.slice(0,6)} 歷史日 K 取得失敗：${e.message}`); }
    await sleep(250);
  }
  const raw = [...byDate.values()].sort((a,b)=>a.date.localeCompare(b.date));
  const manual = L.parseManualSplit(settings().manualSplit[symbol]);
  const adj = L.adjustSplits(raw, manual);
  DB.market.history[symbol] = adj.bars;
  DB.market.adjustments[symbol] = adj.adjustments;
  DB.market.historyMeta[symbol] = { source:'TWSE STOCK_DAY 個股月成交資訊（原始價格，分割接續、不還原配息）',
    fetchedAt:new Date().toISOString(), bars: adj.bars.length,
    from: adj.bars[0]?.date, to: adj.bars[adj.bars.length-1]?.date };
  save();
  logFetch(`✓ ${symbol} 歷史日 K ${adj.bars.length} 根（${DB.market.historyMeta[symbol].from} ～ ${DB.market.historyMeta[symbol].to}）${adj.adjustments.length?'；分割接續調整 '+adj.adjustments.length+' 處':''}`);
}
async function fetchTaiexHistory() {
  const byDate = new Map((DB.market.history.taiex || []).map(b => [b.date, b]));
  for (const stamp of monthStamps(14)) {
    const urls = [
      `https://www.twse.com.tw/rwd/zh/indicesReport/MI_5MINS_HIST?response=json&date=${stamp}`,
      `https://www.twse.com.tw/indicesReport/MI_5MINS_HIST?response=json&date=${stamp}`
    ];
    let got = false;
    for (const url of urls) {
      try {
        const json = JSON.parse(await fetchRaw(url));
        const rows = json.data || (Array.isArray(json) ? json : []);
        for (const r of rows) {
          let bar = null;
          if (Array.isArray(r) && r.length >= 5)
            bar = { date: rocToISO(r[0]), open:num(r[1]), high:num(r[2]), low:num(r[3]), close:num(r[4]) };
          else if (r && typeof r === 'object') {
            const vals = Object.values(r);
            bar = { date: rocToISO(r.Date || r['日期'] || vals[0]),
                    open:num(r.OpeningIndex ?? r['開盤指數'] ?? vals[1]),
                    high:num(r.HighestIndex ?? r['最高指數'] ?? vals[2]),
                    low:num(r.LowestIndex ?? r['最低指數'] ?? vals[3]),
                    close:num(r.ClosingIndex ?? r['收盤指數'] ?? vals[4]) };
          }
          if (bar && bar.date && L.isNum(bar.close) && L.isNum(bar.high) && L.isNum(bar.low)) {
            byDate.set(bar.date, bar); got = true;
          }
        }
        if (got) break;
      } catch { /* try next variant */ }
    }
    if (!got) logFetch(`⚠ 加權指數 ${stamp.slice(0,6)} 歷史取得失敗`);
    await sleep(250);
  }
  DB.market.history.taiex = [...byDate.values()].sort((a,b)=>a.date.localeCompare(b.date));
  DB.market.historyMeta.taiex = { source:'TWSE MI_5MINS_HIST 加權指數歷史資料',
    fetchedAt:new Date().toISOString(), bars: DB.market.history.taiex.length,
    from: DB.market.history.taiex[0]?.date, to: DB.market.history.taiex.at(-1)?.date };
  save();
  logFetch(`✓ 加權指數歷史日 K ${DB.market.history.taiex.length} 根`);
}
function parseVixText(text, todayCompact) {
  // Lines are tab/comma separated: date, time, value[, ...]. Take latest row <= today.
  let best = null;
  for (const line of String(text).split(/\r?\n/)) {
    const p = line.split(/[\t,]/).map(x => x.trim());
    if (p.length < 3) continue;
    const d = p[0].replace(/\D/g,'');
    const v = num(p[2]);
    if (!/^\d{8}$/.test(d) || v === null || v <= 0 || v > 200) continue;
    if (todayCompact && d > todayCompact) continue;
    if (!best || d > best.dateCompact || (d === best.dateCompact && p[1] > best.time))
      best = { dateCompact:d, date:rocToISO(d), time:p[1], value:v };
  }
  return best;
}
async function fetchVix() {
  const today = taipeiNow().date.replace(/-/g,'');
  const errors = [];
  try {
    const text = await fetchRaw(`https://www.taifex.com.tw/cht/7/getVixData?filesname=${today}`);
    const v = parseVixText(text, today);
    if (v) { DB.market.vix = { ...v, source:'TAIFEX 臺指選擇權波動率指數盤中資料 (getVixData)', fetchedAt:new Date().toISOString() };
      save(); logFetch(`✓ VIXTWN ${v.value}（TAIFEX ${v.date} ${v.time}）`); return; }
    errors.push('盤中資料無可解析列');
  } catch (e) { errors.push(e.message); }
  const yyyymm = today.slice(0,6);
  const buf = await fetchRaw(`https://www.taifex.com.tw/file/taifex/Dailydownload/vix/log2data/${yyyymm}new.txt`, 'buffer');
  let text;
  try { text = new TextDecoder('big5').decode(buf); }
  catch { text = new TextDecoder().decode(buf); }
  const v = parseVixText(text, today);
  if (!v) throw new Error('VIXTWN 取得失敗：' + errors.join('；'));
  DB.market.vix = { ...v, source:'TAIFEX VIXTWN 每日檔案 (log2data，約 13:45 值)', fetchedAt:new Date().toISOString() };
  save();
  logFetch(`✓ VIXTWN ${v.value}（TAIFEX 每日檔案 ${v.date} ${v.time}）`);
}
let calculating = false;
/* On-demand calculation: tap anytime, no time-of-day restriction.
   Fetches latest available data (direct, then user proxy), recomputes
   scores/Supertrend/VIX. On fetch failure it computes from manual/cached
   inputs and labels them stale/manual — never fakes realtime. */
async function calculateNow() {
  if (calculating) return;
  calculating = true;
  const btn = $('#btn-calc');
  if (btn) { btn.disabled = true; btn.textContent = '計算中…'; }
  $('#fetch-log').textContent = '';
  const steps = [
    ['即時行情', fetchRealtime], ['iNAV', fetchINav], ['VIXTWN', fetchVix],
    ['0050 歷史', () => fetchHistory('0050')],
    ['00981A 歷史', () => fetchHistory('00981A')],
    ['加權歷史', fetchTaiexHistory]
  ];
  let ok = 0; const failed = [];
  try {
    for (const [name, fn] of steps) {
      try { await fn(); ok++; }
      catch (e) { failed.push(name); logFetch(`✗ ${name} 失敗：${e.message}（可設定 CORS Proxy，或手動輸入）`); }
      render();
    }
  } finally {
    const now = taipeiNow();
    DB.lastCalcAt = now.date + ' ' + now.time;
    DB.lastCalcNote = failed.length
      ? `部分資料取得失敗（${failed.join('、')}），已用手動／已保存資料計算，請確認日期時間`
      : '已取得最新可用資料';
    save(); render();
    if (btn) { btn.disabled = false; btn.textContent = '立即計算'; }
    calculating = false;
    banner(failed.length
      ? '計算完成（部分資料失敗，已用手動／已保存資料計算並標示時間）。失敗項目可手動補齊或用截圖 OCR。'
      : '計算完成，請確認每項來源與時間。', failed.length > 0);
  }
}

/* ---------------- scoring assembly ---------------- */
function effectiveQuote(symbol) {
  const q = DB.market.quotes[symbol] || {};
  const m = DB.manual[symbol] || {};
  const pick = (k) => L.isNum(m[k]) ? m[k] : (L.isNum(q[k]) ? q[k] : null);
  return {
    price: pick('price'), high: pick('high'), low: pick('low'), prevClose: pick('prevClose'),
    volumeShares: pick('volumeShares'), estVolumeManual: L.isNum(m.estVolume) ? m.estVolume : null,
    iNavManual: L.isNum(m.iNav) ? m.iNav : null,
    date: q.date || null, time: q.time || '', source: q.source || null,
    manualAt: DB.manual.at, hasManual: Object.values(m).some(L.isNum)
  };
}
function computeSymbol(symbol) {
  const s = settings(), now = taipeiNow(), q = effectiveQuote(symbol);
  const hist = DB.market.history[symbol] || [];
  const prior = hist.filter(b => b.date < now.date);
  const closes = prior.map(b => b.close);
  const highs = prior.map(b => b.high), lows = prior.map(b => b.low);
  if (L.isNum(q.price)) {
    closes.push(q.price);
    highs.push(L.isNum(q.high) ? q.high : q.price);
    lows.push(L.isNum(q.low) ? q.low : q.price);
  }
  let est = null, estFormula = '';
  if (L.isNum(q.estVolumeManual)) { est = q.estVolumeManual; estFormula = '手動輸入預估全日成交量'; }
  else if (L.isNum(q.volumeShares)) {
    if (q.date === now.date) {
      const e = L.estimateFullDayVolume(q.volumeShares, now.minutes);
      if (e) { est = e.volume; estFormula = e.formula; }
    } else { est = q.volumeShares; estFormula = '非今日行情量，未做盤中推估（請確認日期）'; }
  }
  const inav = DB.market.inav[symbol];
  let iNav = null, iNavReliable = false, iNavNote = '無 iNAV 資料';
  if (L.isNum(q.iNavManual)) {
    iNav = q.iNavManual; iNavReliable = true;
    iNavNote = `手動輸入 iNAV（${DB.manual.at || ''}），請確認與市價同步`;
  } else if (inav && L.isNum(inav.value)) {
    iNav = inav.value;
    const sameDay = inav.date === (q.date || now.date);
    const toMin = (t) => { const m = String(t||'').match(/(\d{1,2}):(\d{2})/); return m ? +m[1]*60 + +m[2] : null; };
    const diff = (toMin(inav.time) !== null && toMin(q.time) !== null)
      ? Math.abs(toMin(inav.time) - toMin(q.time)) : null;
    iNavReliable = sameDay && (diff === null || diff <= 30);
    iNavNote = `${inav.source}｜${inav.date} ${inav.time}${iNavReliable ? '' : '（與市價不同步，不視為可靠 iNAV）'}`;
  }
  const vixObj = L.isNum(DB.manual.vix)
    ? { value: DB.manual.vix, source:'手動輸入', date: now.date, time:'' }
    : DB.market.vix;
  const scored = L.scoreETF({
    closes, highs, lows, price: q.price, prevClose: q.prevClose,
    estVolume: est, priorVolumes: prior.map(b => b.volume),
    vix: vixObj ? vixObj.value : null, iNav, iNavReliable
  }, s);
  const quotas = L.quotaUsed(DB.state, symbol, now.date.slice(0,7));
  const decision = L.decideAdd(symbol, scored, quotas, s);
  return { symbol, q, scored, decision, quotas, estVolume: est, estFormula,
           iNav, iNavNote, vixObj, histBars: hist.length, priorBars: prior.length };
}
function staleTag(dateStr) {
  if (!dateStr) return ' <span class="stale">（無日期）</span>';
  return dateStr === taipeiNow().date ? '' : ` <span class="stale">（非今日資料：${esc(dateStr)}，非即時）</span>`;
}
const COMP_LABEL = { rsi:'RSI(14)／25', position:'20 日價格位置／20', drawdown:'60 日高點回撤／20',
                     vix:'VIXTWN／20', volume:'下跌成交量／5', premium:'ETF 折溢價／10' };
function compValueText(key, c) {
  if (c.value === null) return '缺資料';
  if (key === 'position' || key === 'drawdown' || key === 'premium') return c.value.toFixed(2) + '%';
  if (key === 'volume') return '量比 ' + c.value.toFixed(2);
  return c.value.toFixed(2);
}
function actionText(d) {
  return { 'regular+panic':'常規＋恐慌加碼', regular:'常規加碼', panic:'恐慌加碼',
           none:'無須操作', paused:'暫緩操作', blocked:'買入受限' }[d.action] || d.action;
}

const HERO_NAME = { '0050':'0050 元大台灣 50', '00981A':'00981A' };
function heroCard(symbol) {
  const r = computeSymbol(symbol), d = r.decision, sc = r.scored;
  const hasData = L.isNum(r.q.price) || r.histBars > 0 || r.q.hasManual;
  const pendingReduce = (DB.state.supertrend.pending || [])
    .some(a => a.symbol === symbol && a.type === 'reduce');
  let color = d.color, badge, amount, scoreText, pct;
  if (!hasData) {
    color = 'grey'; badge = '尚未計算'; amount = '點「立即計算」開始';
    scoreText = '-- <span class="of">/ 100</span>'; pct = 0;
  } else {
    scoreText = sc.complete
      ? `${sc.total} <span class="of">/ 100</span>`
      : `${sc.minRounded}–${sc.maxRounded} <span class="of">/ 100</span>`;
    pct = Math.max(0, Math.min(100, sc.complete ? sc.total : sc.maxRounded));
    if (pendingReduce) { color = 'red'; badge = '減碼待執行'; amount = '依 Supertrend 風控減碼'; }
    else if (d.action === 'regular+panic' || d.action === 'panic') {
      color = 'green'; badge = '恐慌加碼條件成立';
      amount = `累計可加碼 NT$${fmt(d.totalAmount)}`;
    } else if (d.action === 'regular') {
      color = 'orange'; badge = '常規加碼條件成立';
      amount = `投入額度 NT$${fmt(d.regularAmount)}`;
    } else if (d.action === 'none') {
      color = 'grey'; badge = '無須操作'; amount = '投入額度 NT$0';
    } else if (d.action === 'blocked') {
      color = 'red'; badge = '暫緩買入';
      amount = d.reasons[0] || '買入受限，請看詳細說明';
    } else {
      color = 'red'; badge = '暫緩操作';
      amount = d.reasons[0] || '資料不足，請補齊後再計算';
    }
  }
  return `<div class="hero-etf">
    <div class="hero-name">${HERO_NAME[symbol]}</div>
    <div class="hero-score ${color}${hasData && !sc.complete ? ' range' : ''}">${scoreText}</div>
    <div class="hero-bar"><i class="${color}" style="width:${pct}%"></i></div>
    <span class="pill ${color}">${esc(badge)}</span>
    <div class="hero-amount">${esc(amount)}</div>
  </div>`;
}
function renderHero() {
  const now = taipeiNow();
  $('#hero-sub').textContent = DB.lastCalcAt
    ? `上次計算 ${DB.lastCalcAt}（台灣時間）`
    : '點一下立即計算，隨時更新分數';
  $('#hero-scores').innerHTML = L.SYMBOLS.map(heroCard).join('');
  const st = supertrendNow();
  const stEl = $('#hero-supertrend');
  if (st.last) {
    stEl.textContent = st.last.direction === 1 ? '多頭' : '空頭';
    stEl.className = 'pill ' + (st.last.direction === 1 ? 'green' : 'red');
  } else { stEl.textContent = '資料不足'; stEl.className = 'pill grey'; }
  const vix = L.isNum(DB.manual.vix) ? { value: DB.manual.vix, source:'手動輸入', date: now.date, time:'' }
                                      : DB.market.vix;
  $('#hero-vix').textContent = vix && L.isNum(vix.value) ? vix.value.toFixed(2) : '--';
  const srcBits = L.SYMBOLS.map(sym => {
    const q = DB.market.quotes[sym];
    return q ? `${sym} ${q.date || ''} ${q.time || ''}` : `${sym} 無自動行情`;
  }).join('｜');
  $('#hero-note').textContent =
    '實際操作受當月額度、資金與折溢價限制；僅提供建議，不直接下單。' +
    (DB.lastCalcNote ? DB.lastCalcNote + '。' : '') +
    `行情時間：${srcBits}` + (vix ? `｜VIXTWN ${vix.date || ''} ${vix.time || ''}（${vix.source}）` : '｜VIXTWN 無資料');
}
function renderToday() {
  renderHero();
  const now = taipeiNow();
  const s = settings();
  $('#etf-cards').innerHTML = L.SYMBOLS.map(symbol => {
    const r = computeSymbol(symbol), d = r.decision, sc = r.scored;
    const rows = Object.keys(COMP_LABEL).map(k => {
      const c = sc.components[k];
      return `<tr><td>${COMP_LABEL[k]}</td><td>${esc(compValueText(k,c))}</td>
        <td>${c.missing ? `<span class="stale">缺（0–${L.COMPONENT_MAX[k]}）</span>` : c.score.toFixed(2)}</td></tr>`;
    }).join('');
    const buyLines = [];
    const mkBuy = (label, amount, pool, kind) => {
      if (!(amount > 0)) return;
      const chk = L.checkBuy(DB.state, symbol, amount, pool, r.q.price, sc, r.quotas, s);
      buyLines.push(`<div class="kv"><span>${label}建議</span><b>${fmt(amount)} 元・約 ${fmt(chk.shares)} 股
        （含費 ${fmt(chk.total)} 元）</b></div>
        ${chk.ok ? '' : `<div class="stale small">${esc(chk.problems.join('；'))}</div>`}
        <button type="button" data-fill-trade="${symbol}|${kind}|${pool}|${amount}|${chk.shares}|${r.q.price ?? ''}|${sc.total ?? ''}">帶入成交確認表（${label}）</button>`);
    };
    mkBuy('常規加碼', d.regularAmount, 'regular', 'regular');
    mkBuy('恐慌加碼', d.panicAmount, 'panic', 'panic');
    // DCA on/after day 6 if not yet done this month
    const month = now.date.slice(0,7);
    const dcaDone = Object.values(DB.state.plans).some(p =>
      p.symbol === symbol && p.kind === 'dca' && p.month === month && p.filledAmount > 0);
    let dcaHtml = '';
    if (+now.date.slice(8) >= s.dcaDay && !dcaDone) {
      const amt = s.amounts[symbol].dca;
      const chk = L.checkBuy(DB.state, symbol, amt, 'dca', r.q.price, sc, r.quotas, s);
      dcaHtml = `<div class="kv"><span>每月 ${s.dcaDay} 日定期定額（本月尚未入帳）</span>
        <b>${fmt(amt)} 元・約 ${fmt(chk.shares)} 股</b></div>
        ${chk.ok ? '' : `<div class="stale small">${esc(chk.problems.join('；'))}</div>`}
        <button type="button" data-fill-trade="${symbol}|dca|dca|${amt}|${chk.shares}|${r.q.price ?? ''}|${sc.total ?? ''}">帶入成交確認表（定期定額）</button>`;
    }
    const pending = (DB.state.supertrend.pending || []).filter(a => a.symbol === symbol);
    return `<details class="card">
      <summary>${symbol} 詳細分數與建議（${sc.complete ? sc.total + ' 分' : sc.minRounded + '–' + sc.maxRounded + ' 分區間'}）</summary>
      <div class="detail-body">
        <div class="pill ${d.color}">${actionText(d)}${d.totalAmount ? '・' + fmt(d.totalAmount) + ' 元' : ''}</div>
        <div class="small muted" style="margin-top:10px">
          現價 ${fmt2(r.q.price)}｜高 ${fmt2(r.q.high)}｜低 ${fmt2(r.q.low)}｜昨收 ${fmt2(r.q.prevClose)}<br>
          iNAV ${fmt2(r.iNav)}｜折溢價 ${sc.premiumPct === null ? '—' : sc.premiumPct.toFixed(2) + '%'}<br>
          預估全日量 ${fmt(r.estVolume)} 股<div class="src">${esc(r.estFormula)}</div>
          剩餘次數：常規 ${d.regularLeft}／${s.limits.regularPerMonth}、恐慌 ${d.panicLeft}／${s.limits.panicPerMonth}
        </div>
      ${d.reasons.length ? `<p class="small ${d.color==='red'?'stale':'muted'}">${esc(d.reasons.join('；'))}</p>` : ''}
      ${pending.length ? `<p class="small stale">待執行風控：${pending.map(a=>esc(a.type+' '+(a.amount?fmt(a.amount)+' 元':'')+'（'+a.reason+'）')).join('；')}</p>` : ''}
      <table><tr><th>項目</th><th>數值</th><th>分數</th></tr>${rows}</table>
      ${buyLines.join('')}${dcaHtml}
      <div class="src" style="margin-top:10px">
        行情：${esc(r.q.source || '尚無自動行情')}${r.q.date ? '｜' + esc(r.q.date) + ' ' + esc(r.q.time) : ''}${staleTag(r.q.date)}
        ${r.q.hasManual ? '｜含手動輸入（' + esc(r.q.manualAt || '') + '）' : ''}<br>
        iNAV：${esc(r.iNavNote)}<br>
        歷史日 K：${r.histBars} 根${DB.market.historyMeta[symbol] ? '｜' + esc(DB.market.historyMeta[symbol].source) + '｜' + esc(DB.market.historyMeta[symbol].from||'') + '～' + esc(DB.market.historyMeta[symbol].to||'') : '（尚未取得）'}
        ${(DB.market.adjustments[symbol]||[]).map(a=>'<br>分割接續：'+esc(a.note)).join('')}
      </div></div></details>`;
  }).join('');
  $$('[data-fill-trade]').forEach(btn => btn.addEventListener('click', () => {
    const [symbol, kind, pool, amount, shares, price, score] = btn.dataset.fillTrade.split('|');
    const f = $('#trade-form');
    f.symbol.value = symbol; f.kind.value = kind; f.pool.value = pool;
    f.targetAmount.value = amount; f.shares.value = shares;
    if (price) f.price.value = price;
    if (score) f.score.value = score;
    f.side.value = 'buy'; f.date.value = taipeiNow().date;
    f.scrollIntoView({ behavior:'smooth' }); updateTradePreview();
  }));
}
function renderManualForms() {
  $('#manual-forms').innerHTML = L.SYMBOLS.map(sym => `
    <h3>${sym}</h3><div class="grid2">
      ${[['price','現價'],['high','當日最高'],['low','當日最低'],['prevClose','昨收'],
         ['volumeShares','目前成交量（股）'],['estVolume','預估全日量（股，選填）'],['iNav','iNAV 預估淨值']]
        .map(([k,label]) => `<label>${label}<input data-manual="${sym}|${k}" type="number" step="any" inputmode="decimal"
          value="${DB.manual[sym][k] ?? ''}"></label>`).join('')}
    </div>`).join('');
  if (L.isNum(DB.manual.vix)) $('#manual-vix').value = DB.manual.vix;
  if (L.isNum(DB.manual.taiex)) $('#manual-taiex').value = DB.manual.taiex;
}
function supertrendNow() {
  const bars = [...(DB.market.history.taiex || [])];
  const now = taipeiNow(), tq = DB.market.taiex;
  const manualTaiex = DB.manual.taiex;
  if (tq && tq.date === now.date && L.isNum(tq.price) && !bars.some(b => b.date === now.date))
    bars.push({ date: now.date, open: tq.open ?? tq.price, high: tq.high ?? tq.price,
                low: tq.low ?? tq.price, close: tq.price });
  else if (L.isNum(manualTaiex) && !bars.some(b => b.date === now.date))
    bars.push({ date: now.date, open: manualTaiex, high: manualTaiex, low: manualTaiex, close: manualTaiex });
  const series = L.supertrendSeries(bars, settings());
  return { bars, series, last: series.at(-1) || null,
           lastFlip: [...series].reverse().find(x => x.flipped) || null };
}
function renderMarket() {
  const now = taipeiNow();
  const vix = L.isNum(DB.manual.vix) ? { value: DB.manual.vix, source:'手動輸入', date: now.date }
                                      : DB.market.vix;
  const tq = DB.market.taiex;
  const st = supertrendNow();
  $('#market-body').innerHTML = `
    <div class="kv"><span>VIXTWN</span><b>${vix ? fmt2(vix.value) : '尚無資料'}</b></div>
    <div class="src">${vix ? esc(vix.source) + '｜' + esc(vix.date || '') + ' ' + esc(vix.time || '') + staleTag(vix.date) : '請自動取得或手動輸入'}</div>
    <div class="kv"><span>加權指數</span><b>${fmt2(L.isNum(DB.manual.taiex) ? DB.manual.taiex : tq?.price)}</b></div>
    <div class="src">${tq ? esc(tq.source) + '｜' + esc(tq.date||'') + ' ' + esc(tq.time||'') + staleTag(tq.date) : '尚無自動行情'}${L.isNum(DB.manual.taiex) ? '｜含手動輸入' : ''}</div>
    <div class="kv"><span>Supertrend 方向</span><b>${st.last ? (st.last.direction === 1 ? '多頭' : '空頭') : '資料不足'}</b></div>
    <div class="kv"><span>趨勢線</span><b>${st.last ? fmt2(st.last.line) : '—'}</b></div>
    <div class="kv"><span>ATR(10, Wilder)</span><b>${st.last ? fmt2(st.last.atr) : '—'}</b></div>
    <div class="kv"><span>最近翻轉日期</span><b>${st.lastFlip ? esc(st.lastFlip.date) + '（翻為' + (st.lastFlip.direction===1?'多':'空') + '）' : '歷史資料中無翻轉'}</b></div>
    <div class="src">加權歷史日 K ${st.bars.length} 根${DB.market.historyMeta.taiex ? '｜' + esc(DB.market.historyMeta.taiex.source) : ''}</div>`;
  const sstate = DB.state.supertrend;
  $('#supertrend-body').innerHTML = `
    <div class="kv"><span>已處理收盤日期</span><b>${esc(sstate.lastProcessedDate || '尚未處理')}</b></div>
    <div class="kv"><span>目前風控方向</span><b>${sstate.direction === 1 ? '多頭' : sstate.direction === -1 ? '空頭' : '未建立'}</b></div>
    <div class="kv"><span>本輪已減碼／免減碼</span><b>${sstate.reducedThisCycle ? '已減碼' : sstate.exemptThisCycle ? '免減碼' : '—'}</b></div>
    <div class="kv"><span>提前回補已使用</span><b>${sstate.earlyBuybackDone ? '是' : '否'}</b></div>
    <div class="kv"><span>0050 剩餘減碼款</span><b>${fmt(sstate.remainingReduce['0050'])} 元</b></div>
    <div class="kv"><span>00981A 剩餘減碼款</span><b>${fmt(sstate.remainingReduce['00981A'])} 元</b></div>
    <div class="kv"><span>待執行（下一交易日）</span><b>${(sstate.pending||[]).length} 項</b></div>
    ${(sstate.pending||[]).map(a=>`<div class="small muted">${esc(a.date)}｜${esc(a.type)} ${esc(a.symbol||'')} ${a.amount?fmt(a.amount)+' 元':''} ${a.suggestedShares?fmt(a.suggestedShares)+' 股':''}｜${esc(a.reason||'')}</div>`).join('')}`;
  $('#source-body').innerHTML = [
    ...L.SYMBOLS.map(sym => {
      const q = DB.market.quotes[sym], iv = DB.market.inav[sym], hm = DB.market.historyMeta[sym];
      return `<div class="kv"><span>${sym} 即時</span><b>${q ? esc(q.date+' '+q.time) : '無'}</b></div>
        <div class="src">${q ? esc(q.source) + '；' + esc(q.volumeNote||'') : ''}${staleTag(q?.date)}</div>
        <div class="kv"><span>${sym} iNAV</span><b>${iv ? fmt2(iv.value) + '（' + esc(iv.date+' '+iv.time) + '）' : '無'}</b></div>
        <div class="kv"><span>${sym} 歷史</span><b>${hm ? hm.bars + ' 根 ' + esc(hm.from||'') + '～' + esc(hm.to||'') : '無'}</b></div>`;
    }),
    `<p class="muted">瀏覽器直接連 TWSE／TAIFEX 常被 CORS 阻擋；App 會先直連，失敗時改用你在策略設定填寫的 Proxy（附的 worker.js 可免費部署至 Cloudflare Workers）。舊資料一律標示日期，不冒充即時行情。</p>`
  ].join('');
}

/* ---------------- assets / records ---------------- */
function renderAssets() {
  const st = DB.state;
  let stockValue = 0; const slices = [];
  const rows = L.SYMBOLS.map(sym => {
    const h = st.holdings[sym], q = effectiveQuote(sym);
    const mv = L.isNum(q.price) ? h.shares * q.price : null;
    if (mv) { stockValue += mv; slices.push({ label: sym, value: mv }); }
    const cost = h.shares * h.avgCost;
    const pl = mv === null ? null : mv - cost;
    return `<div class="kv"><span>${sym} 持股</span><b>${fmt(h.shares)} 股・均價 ${fmt2(h.avgCost)}</b></div>
      <div class="kv"><span>${sym} 市值／損益</span><b>${mv===null?'無現價':fmt(mv)+' 元'}／${pl===null?'—':(pl>=0?'+':'')+fmt(pl)+' 元'}</b></div>`;
  }).join('');
  slices.push({ label:'現金', value: Math.max(0, st.cash) });
  $('#assets-body').innerHTML = `
    <div class="kv"><span>總資產（市值＋現金）</span><b>${fmt(stockValue + st.cash)} 元</b></div>
    <div class="kv"><span>股票市值</span><b>${fmt(stockValue)} 元</b></div>
    <div class="kv"><span>可用現金</span><b>${fmt(st.cash)} 元</b></div>${rows}
    <h3>資金池餘額</h3>
    ${L.POOL_KEYS.map(k=>`<div class="kv"><span>${L.POOL_LABELS[k]}</span><b>${fmt(st.pools[k])} 元</b></div>`).join('')}
    <p class="src">資金池為記帳分類，總和應與可用現金對帳；若不一致請於週五對帳時修正初始設定。</p>`;
  drawPie(slices.filter(x => x.value > 0));
  renderInitForm(); renderReconcile();
}
function drawPie(slices) {
  const cv = $('#pie'), ctx = cv.getContext('2d');
  const colors = ['#175cd3','#f79009','#12b76a','#6941c6'];
  ctx.clearRect(0,0,cv.width,cv.height);
  const total = slices.reduce((a,b)=>a+b.value,0);
  $('#pie-legend').textContent = total > 0
    ? slices.map((x,i)=>`${x.label} ${(x.value/total*100).toFixed(1)}%`).join('・') : '尚無資產資料';
  if (!total) return;
  let a = -Math.PI/2;
  slices.forEach((x,i) => {
    const sweep = x.value/total*Math.PI*2;
    ctx.beginPath(); ctx.moveTo(160,160);
    ctx.arc(160,160,140,a,a+sweep); ctx.closePath();
    ctx.fillStyle = colors[i % colors.length]; ctx.fill();
    a += sweep;
  });
}
function renderInitForm() {
  const st = DB.state;
  $('#init-fields').innerHTML = `
    <div class="grid2"><label>可用現金（元）<input name="cash" type="number" step="any" value="${st.cash}"></label></div>
    ${L.SYMBOLS.map(sym=>`<div class="grid2">
      <label>${sym} 持股股數<input name="shares_${sym}" type="number" step="1" value="${st.holdings[sym].shares}"></label>
      <label>${sym} 平均成本<input name="avg_${sym}" type="number" step="any" value="${st.holdings[sym].avgCost}"></label></div>`).join('')}
    <div class="grid2">${L.POOL_KEYS.map(k=>
      `<label>${L.POOL_LABELS[k]}（元）<input name="pool_${k}" type="number" step="any" value="${st.pools[k]}"></label>`).join('')}</div>`;
}
function renderReconcile() {
  const items = ['券商現金餘額與 App 可用現金一致','0050／00981A 持股股數與券商一致',
    '平均成本與券商一致','六個資金池總和與可用現金一致','本週成交紀錄皆已入帳且無重複',
    '加碼次數（常規／恐慌）與實際成交一致','減碼待回補池餘額正確'];
  const weekKey = taipeiNow().date;
  $('#reconcile-body').innerHTML =
    `<p class="muted small">建議每週五收盤後逐項核對（勾選狀態以日期保存）。</p>` +
    items.map((t,i)=>`<label style="color:var(--text)"><input type="checkbox" data-reconcile="${i}"
      style="display:inline;width:auto;min-height:0;margin-right:8px"
      ${DB.reconcile.checks[weekKey+':'+i] ? 'checked' : ''}>${esc(t)}</label>`).join('');
  $$('[data-reconcile]').forEach(cb => cb.addEventListener('change', () => {
    DB.reconcile.checks[weekKey+':'+cb.dataset.reconcile] = cb.checked; save();
  }));
}
function filteredTrades() {
  const from = $('#filter-from').value, to = $('#filter-to').value, sym = $('#filter-symbol').value;
  return DB.state.trades.filter(t =>
    (!from || t.date >= from) && (!to || t.date <= to) && (!sym || t.symbol === sym));
}
function renderRecords() {
  const rows = filteredTrades().slice().reverse();
  $('#records-body').innerHTML = rows.length ? rows.map(t => `
    <div class="record"><b>${esc(t.date)}｜${esc(t.symbol)}｜${t.side==='buy'?'買入':'賣出'} ${fmt(t.shares)} 股 @ ${fmt2(t.price)}</b>
    <div class="small muted">類型 ${esc(t.kind||'')}｜分數 ${t.score ?? '—'}｜費用 ${fmt2(t.fee)}｜${t.side==='buy'?'總成本':'淨收入'} ${fmt(t.total)} 元
    ｜資金池 ${esc(L.POOL_LABELS[t.pool]||t.pool||'')}｜狀態 ${esc(t.status||'filled')}
    ${t.planRemaining !== undefined ? '｜計畫剩餘 ' + fmt(t.planRemaining) + ' 元' : ''}<br>${esc(t.reason||'')}</div></div>`).join('')
    : '<p class="muted">尚無符合條件的操作紀錄。</p>';
  const planSel = $('#trade-plan');
  const open = Object.values(DB.state.plans).filter(p => p.status !== 'done');
  planSel.innerHTML = '<option value="">建立新計畫</option>' + open.map(p =>
    `<option value="${esc(p.id)}">${esc(p.symbol)} ${esc(p.kind)} ${esc(p.month)} 剩餘 ${fmt(L.planRemaining(p))} 元</option>`).join('');
}
function download(name, content, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

/* ---------------- settings ---------------- */
function renderSettings() {
  const s = settings();
  const amt = (sym,k,label) => `<label>${sym} ${label}（元）<input name="amt_${sym}_${k}" type="number" step="1" value="${s.amounts[sym][k]}"></label>`;
  $('#settings-fields').innerHTML = `
    <label>CORS Proxy 網址（選填，部署 worker.js 後填入）
      <input name="proxyBaseUrl" type="url" placeholder="https://your-worker.workers.dev" value="${esc(s.proxyBaseUrl||'')}"></label>
    <div class="grid2">
      <label>手續費率（%）<input name="feeRatePct" type="number" step="0.0001" value="${s.feeRate*100}"></label>
      <label>最低手續費（元）<input name="minFee" type="number" step="1" value="${s.minFee}"></label>
      <label>賣出交易稅率（%，預設 0）<input name="sellTaxPct" type="number" step="0.0001" value="${(s.sellTaxRate||0)*100}"></label>
      <label>定期定額日（每月幾日）<input name="dcaDay" type="number" step="1" min="1" max="28" value="${s.dcaDay}"></label>
      <label>常規門檻（分）<input name="thrRegular" type="number" step="1" value="${s.thresholds.regular}"></label>
      <label>恐慌門檻（分）<input name="thrPanic" type="number" step="1" value="${s.thresholds.panic}"></label>
      <label>溢價暫緩門檻（%）<input name="premiumBlockPct" type="number" step="0.1" value="${s.premiumBlockPct}"></label>
      <label>常規加碼每月上限（次）<input name="limitRegular" type="number" step="1" value="${s.limits.regularPerMonth}"></label>
      <label>恐慌加碼每月上限（次）<input name="limitPanic" type="number" step="1" value="${s.limits.panicPerMonth}"></label>
      <label>Supertrend ATR Length<input name="stLen" type="number" step="1" value="${s.supertrend.atrLength}"></label>
      <label>Supertrend Factor<input name="stFactor" type="number" step="0.1" value="${s.supertrend.factor}"></label>
      <label>0050 減碼比例（%）<input name="reduce0050" type="number" step="1" value="${s.reducePct['0050']*100}"></label>
      <label>00981A 減碼比例（%）<input name="reduce00981A" type="number" step="1" value="${s.reducePct['00981A']*100}"></label>
      <label>提前回補上限（兩檔減碼淨款 %）<input name="earlyCap" type="number" step="1" value="${s.earlyBuybackCapPct*100}"></label>
      <label>0050 手動分割（例 2025-06-18:4，選填）<input name="split0050" type="text" value="${esc(s.manualSplit['0050']||'')}"></label>
      <label>00981A 手動分割（選填）<input name="split00981A" type="text" value="${esc(s.manualSplit['00981A']||'')}"></label>
    </div>
    <div class="grid2">
      ${amt('0050','dca','定期定額')}${amt('0050','regular','常規加碼')}${amt('0050','panic','恐慌加碼')}
      ${amt('00981A','dca','定期定額')}${amt('00981A','regular','常規加碼')}${amt('00981A','panic','恐慌加碼')}
    </div>
    <details><summary>評分級距（進階，JSON）</summary>
      <p class="muted small">上限型（RSI／位置／折溢價）：[[上限,分數],...]，最後一列上限用 null 表示無上限。
      下限型（回撤／VIX／量比）：{"multiplier":倍率,"tiers":[[下限,原始分數],...]}</p>
      ${['rsi','position','premium'].map(k=>`<label>${k} 級距<textarea name="score_${k}">${esc(JSON.stringify(s.scoring[k].map(([a,b])=>[a===Infinity?null:a,b])))}</textarea></label>`).join('')}
      ${['drawdown','vix','volume'].map(k=>`<label>${k} 級距<textarea name="score_${k}">${esc(JSON.stringify(s.scoring[k]))}</textarea></label>`).join('')}
    </details>`;
  $('#notify-status').textContent = 'Notification' in window
    ? '目前權限：' + Notification.permission : '此瀏覽器不支援 Notification API';
}

/* ---------------- OCR ---------------- */
let tesseractLoading = null;
function loadTesseract() {
  if (window.Tesseract) return Promise.resolve();
  if (!tesseractLoading) tesseractLoading = new Promise((resolve, reject) => {
    const sc = document.createElement('script');
    sc.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
    sc.onload = resolve; sc.onerror = () => reject(new Error('Tesseract.js 載入失敗（需要網路）'));
    document.head.appendChild(sc);
  });
  return tesseractLoading;
}
async function runOCR(file) {
  const status = $('#ocr-status');
  status.textContent = '載入 OCR 引擎並辨識中…（首次載入需下載語言資料）';
  try {
    await loadTesseract();
    const { data } = await window.Tesseract.recognize(file, 'chi_tra+eng');
    const text = data.text || '';
    const numbers = (text.match(/\d{1,3}(?:,\d{3})*(?:\.\d+)?/g) || []).map(x => x.replace(/,/g,''));
    status.textContent = '辨識完成。請在下方確認表逐項核對、修正後再按「確認帶入」，不會自動套用。';
    $('#ocr-form').innerHTML = `
      <details><summary>OCR 原始文字</summary><pre class="small" style="white-space:pre-wrap">${esc(text)}</pre></details>
      <p class="small muted">辨識到的數字：${esc(numbers.slice(0,40).join('、'))}</p>
      ${L.SYMBOLS.map(sym=>`<h3>${sym}（確認後帶入）</h3><div class="grid2">
        ${[['price','現價'],['high','最高'],['low','最低'],['prevClose','昨收'],['volumeShares','成交量（股）'],['iNav','iNAV']]
          .map(([k,label])=>`<label>${label}<input data-ocr="${sym}|${k}" type="number" step="any" inputmode="decimal"></label>`).join('')}
      </div>`).join('')}
      <button type="button" id="ocr-apply" class="primary">確認無誤，帶入行情</button>`;
    $('#ocr-apply').addEventListener('click', () => {
      $$('[data-ocr]').forEach(inp => {
        if (inp.value === '') return;
        const [sym,k] = inp.dataset.ocr.split('|');
        DB.manual[sym][k] = parseFloat(inp.value);
      });
      DB.manual.at = taipeiNow().date + ' ' + taipeiNow().time + '（OCR 確認帶入）';
      save(); render(); banner('OCR 確認資料已帶入並重新評分。');
    });
  } catch (e) { status.textContent = 'OCR 失敗：' + e.message + '。請改用手動輸入。'; }
}

/* ---------------- trade form ---------------- */
function updateTradePreview() {
  const f = $('#trade-form');
  const price = parseFloat(f.price.value), shares = parseInt(f.shares.value, 10);
  if (!(price > 0) || !(shares > 0)) { $('#trade-preview').textContent = ''; return; }
  const s = settings();
  $('#trade-preview').textContent = f.side.value === 'buy'
    ? `預估總成本 ${fmt(L.buyCost(shares, price, s).total)} 元（含手續費 ${fmt2(L.buyCost(shares, price, s).fee)} 元）`
    : `預估淨收入 ${fmt(L.sellProceeds(shares, price, s).net)} 元（手續費 ${fmt2(L.sellProceeds(shares, price, s).fee)} 元）`;
}
function submitTrade(ev) {
  ev.preventDefault();
  const f = ev.target, s = settings();
  const symbol = f.symbol.value, kind = f.kind.value, side = f.side.value;
  const poolByKind = { dca:'dca', regular:'regular', panic:'panic',
    reduce: symbol === '0050' ? 'reduce0050' : 'reduce00981A',
    buyback: symbol === '0050' ? 'reduce0050' : 'reduce00981A',
    earlyBuyback:'reduce0050', manual: f.pool.value };
  const pool = f.pool.value || poolByKind[kind];
  let planId = f.planId.value || null;
  if (!planId && ['dca','regular','panic'].includes(kind)) {
    planId = uid();
    const target = parseFloat(f.targetAmount.value) ||
      (kind === 'dca' ? s.amounts[symbol].dca : s.amounts[symbol][kind]);
    L.createPlan(DB.state, { id: planId, symbol, kind, date: f.date.value, targetAmount: target });
  }
  const trade = { id: uid(), date: f.date.value, symbol, side, kind,
    shares: parseInt(f.shares.value,10), price: parseFloat(f.price.value), pool, planId,
    score: f.score.value === '' ? null : parseInt(f.score.value,10),
    reason: f.reason.value || kind };
  const r = L.applyTrade(DB.state, trade, s);
  if (!r.ok) { banner('入帳失敗：' + r.error, true); return; }
  if (side === 'sell' && kind === 'reduce') L.recordReduceProceeds(DB.state, symbol, r.trade.total);
  if (side === 'buy' && (kind === 'buyback' || kind === 'earlyBuyback')) {
    // Pending wind-control actions for this symbol are considered executed
    // once the user confirms the buyback fill.
    DB.state.supertrend.pending = (DB.state.supertrend.pending || [])
      .filter(a => !(a.symbol === symbol && (a.type === 'buyback' || a.type === 'earlyBuyback')));
  }
  if (side === 'sell' && kind === 'reduce')
    DB.state.supertrend.pending = (DB.state.supertrend.pending || [])
      .filter(a => !(a.symbol === symbol && a.type === 'reduce'));
  save(); render();
  banner(`已入帳：${symbol} ${side==='buy'?'買入':'賣出'} ${fmt(trade.shares)} 股，金額 ${fmt(r.trade.total)} 元。`);
}
function runCloseCheck() {
  const st = supertrendNow();
  if (!st.last) { banner('加權歷史日 K 不足，無法計算 Supertrend。請先自動取得資料。', true); return; }
  const r0050 = computeSymbol('0050');
  const score = r0050.scored.complete ? r0050.scored.total : null;
  const res = L.processCloseSignal(DB.state, {
    date: st.last.date, direction: st.last.direction, score0050: score,
    holdingsShares: { '0050': DB.state.holdings['0050'].shares,
                      '00981A': DB.state.holdings['00981A'].shares }
  }, settings());
  save(); render();
  banner(res.actions.length
    ? '收盤訊號：' + res.actions.map(a => a.type + (a.symbol ? ' ' + a.symbol : '')).join('；') + '（下一交易日執行）'
    : '收盤檢查完成：無新的風控動作。' + (res.note ? '（' + res.note + '）' : ''));
}

/* ---------------- passive info (no time-gated reminders) ---------------- */
function checkReminders() {
  // Calculation is on-demand at any time. Only passive note: DCA day.
  const now = taipeiNow(), s = settings();
  if (+now.date.slice(8) === s.dcaDay) {
    const el = $('#reminder');
    el.textContent = `今天是每月 ${s.dcaDay} 日定期定額日（0050 ${fmt(s.amounts['0050'].dca)} 元、00981A ${fmt(s.amounts['00981A'].dca)} 元），需要時點「立即計算」即可。`;
    el.classList.remove('hidden');
  }
}

/* ---------------- render / events ---------------- */
function render() {
  renderToday(); renderMarket(); renderAssets(); renderRecords(); renderSettings();
}
function init() {
  $('#trade-pool').innerHTML = L.POOL_KEYS.map(k=>`<option value="${k}">${L.POOL_LABELS[k]}</option>`).join('');
  $('#trade-form').date.value = taipeiNow().date;
  renderManualForms(); render();
  $$('.tabbar button').forEach(b => b.addEventListener('click', () => {
    $$('.tabbar button').forEach(x => x.classList.toggle('active', x === b));
    $$('.tab').forEach(t => t.classList.toggle('active', t.id === 'tab-' + b.dataset.tab));
    window.scrollTo({ top: 0 });
  }));
  $('#btn-calc').addEventListener('click', calculateNow);
  $('#btn-manual-jump').addEventListener('click', () =>
    $('#manual-card').scrollIntoView({ behavior:'smooth' }));
  $('#btn-ocr-jump').addEventListener('click', () =>
    $('#ocr-card').scrollIntoView({ behavior:'smooth' }));
  $('#btn-supertrend-run').addEventListener('click', runCloseCheck);
  $('#btn-manual-apply').addEventListener('click', () => {
    $$('[data-manual]').forEach(inp => {
      const [sym,k] = inp.dataset.manual.split('|');
      if (inp.value === '') delete DB.manual[sym][k];
      else DB.manual[sym][k] = parseFloat(inp.value);
    });
    DB.manual.vix = $('#manual-vix').value === '' ? null : parseFloat($('#manual-vix').value);
    DB.manual.taiex = $('#manual-taiex').value === '' ? null : parseFloat($('#manual-taiex').value);
    DB.manual.at = taipeiNow().date + ' ' + taipeiNow().time + '（手動輸入）';
    DB.lastCalcAt = taipeiNow().date + ' ' + taipeiNow().time; DB.lastCalcNote = '以手動輸入資料計算'; save(); render(); banner('手動資料已套用並重新評分。');
  });
  $('#ocr-file').addEventListener('change', (e) => { if (e.target.files[0]) runOCR(e.target.files[0]); });
  $('#trade-form').addEventListener('submit', submitTrade);
  $('#trade-form').addEventListener('input', updateTradePreview);
  $('#init-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const f = ev.target, st = DB.state;
    st.cash = parseFloat(f.cash.value) || 0;
    for (const sym of L.SYMBOLS) {
      st.holdings[sym].shares = parseInt(f['shares_'+sym].value,10) || 0;
      st.holdings[sym].avgCost = parseFloat(f['avg_'+sym].value) || 0;
    }
    for (const k of L.POOL_KEYS) st.pools[k] = parseFloat(f['pool_'+k].value) || 0;
    save(); render(); banner('初始設定已儲存。');
  });
  ['filter-from','filter-to','filter-symbol'].forEach(id =>
    $('#'+id).addEventListener('change', renderRecords));
  $('#btn-csv').addEventListener('click', () => {
    const head = '日期,標的,方向,類型,分數,成交價格,成交股數,費用,金額,資金池,原因,狀態\n';
    const body = filteredTrades().map(t => [t.date,t.symbol,t.side,t.kind||'',t.score??'',t.price,
      t.shares,t.fee?.toFixed(2),Math.round(t.total),L.POOL_LABELS[t.pool]||t.pool||'',
      '"'+String(t.reason||'').replace(/"/g,'""')+'"',t.status||''].join(',')).join('\n');
    download('dual-etf-records.csv', '﻿' + head + body, 'text/csv;charset=utf-8');
  });
  $('#btn-backup').addEventListener('click', () =>
    download('dual-etf-v51-backup.json', JSON.stringify(DB, null, 2), 'application/json'));
  $('#import-file').addEventListener('change', async (e) => {
    const file = e.target.files[0]; if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (!data.state || !data.settings) throw new Error('備份格式不正確');
      if (!confirm('匯入備份將覆蓋目前所有本機資料，確定繼續？')) return;
      DB = Object.assign(defaultDB(), data);
      DB.settings = L.mergeSettings(DB.settings);
      save(); renderManualForms(); render(); banner('備份已匯入。');
    } catch (err) { banner('匯入失敗：' + err.message, true); }
  });
  $('#settings-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const f = ev.target, s = settings();
    try {
      s.proxyBaseUrl = f.proxyBaseUrl.value.trim();
      s.feeRate = parseFloat(f.feeRatePct.value) / 100;
      s.minFee = parseFloat(f.minFee.value) || 0;
      s.sellTaxRate = parseFloat(f.sellTaxPct.value) / 100;
      s.dcaDay = parseInt(f.dcaDay.value,10);
      s.thresholds = { regular: parseInt(f.thrRegular.value,10), panic: parseInt(f.thrPanic.value,10) };
      s.premiumBlockPct = parseFloat(f.premiumBlockPct.value);
      s.limits = { regularPerMonth: parseInt(f.limitRegular.value,10),
                   panicPerMonth: parseInt(f.limitPanic.value,10) };
      s.supertrend = { atrLength: parseInt(f.stLen.value,10), factor: parseFloat(f.stFactor.value) };
      s.reducePct = { '0050': parseFloat(f.reduce0050.value)/100,
                      '00981A': parseFloat(f.reduce00981A.value)/100 };
      s.earlyBuybackCapPct = parseFloat(f.earlyCap.value) / 100;
      s.manualSplit = { '0050': f.split0050.value.trim(), '00981A': f.split00981A.value.trim() };
      for (const sym of L.SYMBOLS) for (const k of ['dca','regular','panic'])
        s.amounts[sym][k] = parseFloat(f[`amt_${sym}_${k}`].value) || 0;
      for (const k of ['rsi','position','premium','drawdown','vix','volume'])
        s.scoring[k] = JSON.parse(f['score_'+k].value);
    } catch (err) { banner('設定格式錯誤，未儲存：' + err.message, true); return; }
    DB.settings = s; save(); render(); banner('策略設定已儲存並即時套用。');
  });
  $('#btn-settings-reset').addEventListener('click', () => {
    if (!confirm('回復 V5.1 預設策略設定？（持股與紀錄不受影響）')) return;
    DB.settings = JSON.parse(JSON.stringify(L.DEFAULT_SETTINGS));
    save(); render(); banner('已回復預設設定。');
  });
  $('#btn-notify').addEventListener('click', async () => {
    if (!('Notification' in window)) { banner('此瀏覽器不支援 Notification API。', true); return; }
    const p = await Notification.requestPermission();
    $('#notify-status').textContent = '目前權限：' + p;
    if (p === 'granted') new Notification('雙 ETF 投資紀律 V5.1', { body: '本機通知已開啟。計算不受時間限制，隨時點「立即計算」即可。' });
  });
  checkReminders();
  if ('serviceWorker' in navigator)
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('SW 註冊失敗', e));
}
document.addEventListener('DOMContentLoaded', init);
