/* Ecom Recon · 看板交互（原生 JS，零依赖） */
'use strict';

const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

const PLATFORM = { tmall: '天猫', douyin: '抖音', amazon: '亚马逊' };
const PLATFORM_COLOR = { tmall: '#e02424', douyin: '#0ea5e9', amazon: '#f59e0b' };
const DIFF_TYPE = {
  DUPLICATE_SETTLEMENT: { label: '重复结算', color: '#dc2626', desc: '同一订单在账单中出现多行（ROW_NUMBER rn>1）' },
  REFUND_STILL_SETTLED: { label: '已退款仍结算', color: '#d97706', desc: 'ERP 已退款，但平台仍按原净额结算' },
  MISSING_IN_ERP: { label: '平台有·ERP无单', color: '#7c3aed', desc: '平台已结算，ERP 中查无此单（反连接）' },
  AMOUNT_MISMATCH: { label: '销售金额不符', color: '#2563eb', desc: '平台成交额与 ERP 销售额不一致' },
  MISSING_PAYOUT: { label: '平台已结·回款未到', color: '#0891b2', desc: '平台已结算，银行流水无对应回款' },
  PAYOUT_MISMATCH: { label: '回款金额不符', color: '#ea580c', desc: '银行回款小于平台净结算' },
  ERP_ONLY: { label: 'ERP有单·平台无结算', color: '#64748b', desc: 'ERP 有已结算订单，平台账单无记录' },
};
const CATEGORY = {
  DUPLICATE_CHARGE: { label: '重复计费', color: '#dc2626' },
  REFUND_TIMING: { label: '退款未冲回', color: '#d97706' },
  ORDER_SYNC: { label: '订单未同步', color: '#7c3aed' },
  AMOUNT_DISCREPANCY: { label: '金额口径', color: '#2563eb' },
  PAYOUT_TIMING: { label: '回款时点', color: '#0891b2' },
  BANK_FEE: { label: '手续费/汇损', color: '#ea580c' },
};
const REVIEW = {
  open: { label: '待处理', cls: 'chip-warn' },
  processing: { label: '处理中', cls: 'chip-blue' },
  confirmed: { label: '已确认', cls: 'chip-ok' },
  ignored: { label: '已忽略', cls: 'chip-gray' },
};
const TRIGGER = { manual: '手动', startup: '冷启动', n8n: 'n8n Webhook', cli: 'CLI', test: '测试' };
const VIEW_META = {
  overview: { title: '总览', sub: '天猫 · 抖音 · 亚马逊 ｜ 核心指标 · 趋势 · 对账健康度（所有数字来自最近一次 ETL 运行）' },
  diffs: { title: '差异工作台', sub: '7 类差异逐笔可筛 · AI 归因 · 人工确认 · 点击任意行下钻订单 360°' },
  etl: { title: 'ETL 与数据质量', sub: '抽取 → 清洗去重 → 加载 → 对账 → 归因 ｜ ODS 原始 vs DWD 清洗后 · 拒收明细 · 运行历史' },
  rules: { title: '口径 · SQL · 接口', sub: '核心口径定义 · SQL 现场执行 · n8n Webhook 控制台 · API 一览' },
};

const state = {
  view: 'overview',
  overview: null, diffs: [], runs: [], explorer: null, sql: [],
  filter: { type: '', platform: '', q: '', needHuman: false, status: '', sort: 'amount_desc' },
  exp: { tab: 'raw', platform: '', q: '' },
  sqlRun: {}, webhookLogs: [],
  selected: null, order: null,
  dailyMetric: 'amount',
  busy: '', aiBusy: false, autoAiDone: false,
  tour: { active: false, idx: 0 },
};

/* ================= utils ================= */
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtMoney = (n, digits = 2) => (n == null ? '—' : '¥' + Number(n).toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits }));
const fmt2 = (n) => (n == null ? '—' : Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const fmtAmt = (n, cur) => (n == null ? '—' : (cur === 'USD' ? '$' : '¥') + fmt2(n));
const fmtPct = (x, d = 1) => (x == null ? '—' : (Number(x) * 100).toFixed(d) + '%');
const fmtWan = (v) => {
  v = Number(v) || 0;
  if (Math.abs(v) >= 10000) { const w = v / 10000; return (Math.abs(w) >= 100 ? w.toFixed(0) : w.toFixed(1)) + '万'; }
  return Math.round(v).toLocaleString('zh-CN');
};
const niceMax = (v) => {
  if (!(v > 0)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / p;
  let m; if (n <= 1) m = 1; else if (n <= 2) m = 2; else if (n <= 2.5) m = 2.5; else if (n <= 5) m = 5; else m = 10;
  return m * p;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hasSymbol = (v) => String(v == null ? '' : v).trim() !== '' && /[¥$,]/.test(String(v));
const isDirtyOrder = (v) => { v = String(v == null ? '' : v); return v !== v.trim() || v !== v.toUpperCase(); };
const visibleSpace = (s) => {
  if (s === s.trim()) return s;
  const lead = s.match(/^\s*/)[0].length, trail = s.match(/\s*$/)[0].length;
  return '␣'.repeat(lead) + s.trim() + '␣'.repeat(trail);
};

async function api(path, opts) {
  opts = opts || {};
  const res = await fetch(path, Object.assign({ headers: { 'Content-Type': 'application/json' } }, opts));
  if (!res.ok) {
    let detail = '';
    try { const j = await res.json(); detail = j.detail || JSON.stringify(j); } catch (e) { detail = res.statusText; }
    throw new Error(detail || ('HTTP ' + res.status));
  }
  return res.json();
}

function toast(msg, kind = 'info', ms = 3600) {
  const box = $('#toasts');
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 400); }, ms);
}

function setBtn(el, on, text) {
  if (!el) return;
  if (on) {
    if (!el.dataset.orig) el.dataset.orig = el.innerHTML;
    el.disabled = true;
    el.innerHTML = '<i class="spin"></i><span>' + esc(text || '处理中…') + '</span>';
  } else {
    el.disabled = false;
    if (el.dataset.orig) el.innerHTML = el.dataset.orig;
  }
}

/* ================= 视图切换 / 路由 ================= */
function setView(view) {
  if (!VIEW_META[view]) view = 'overview';
  state.view = view;
  $$('.view').forEach((v) => v.classList.toggle('active', v.dataset.view === view));
  $$('.nav-item').forEach((a) => a.classList.toggle('active', a.dataset.view === view));
  $('#viewTitle').textContent = VIEW_META[view].title;
  $('#viewSub').textContent = VIEW_META[view].sub;
}

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const parts = raw.split('?');
  const seg = parts[0].split('/').filter(Boolean);
  const view = VIEW_META[seg[0]] ? seg[0] : 'overview';
  const order = seg[1] ? decodeURIComponent(seg[1]).toUpperCase() : null;
  let params = new URLSearchParams(parts[1] || '');
  return { view, order, params };
}

function onRoute() {
  const { view, order, params } = parseHash();
  setView(view);
  if (order) openDrawer(order);
  else if (state.selected) closeDrawer({ silent: true });
  if (params.get('tour') === '1') {
    history.replaceState(null, '', '#/' + view);
    startTour();
  }
}

/* ================= 徽章 ================= */
function renderBadges(ov) {
  if (!ov || ov.empty) return;
  const ai = ov.ai, k = ov.kpi, el = $('#badgeAi');
  if (state.aiBusy) {
    el.className = 'badge badge-ai busy';
    el.innerHTML = '<i class="dot"></i>AI 归因中…（调用大模型）';
  } else if (ai.mode === 'llm') {
    el.className = 'badge badge-ai ok';
    el.innerHTML = '<i class="dot"></i>AI 归因：大模型 ' + esc(ai.model) + ' · ' + ai.llm_rows + '/' + k.diff_count + ' 条';
  } else if (ai.available) {
    el.className = 'badge badge-ai warn';
    el.innerHTML = '<i class="dot"></i>AI 归因：规则引擎（可升级大模型）';
  } else {
    el.className = 'badge badge-ai warn';
    el.innerHTML = '<i class="dot"></i>AI 归因：规则引擎（未配置 Key）';
  }
  $('#badgeDate').innerHTML = '<i class="dot"></i>数据日期 ' + esc(ov.date_range.min_date) + ' ~ ' + esc(ov.date_range.max_date);
  const r = ov.latest_run;
  $('#badgeEtl').innerHTML = '<i class="dot"></i>最近 ETL ' + (r.duration_ms / 1000).toFixed(2) + 's · #' + r.seq + ' · ' + (TRIGGER[r.trigger] || esc(r.trigger));
  $('#badgeReview').innerHTML = '<i class="dot"></i>人工确认：已处理 ' + (k.review_confirmed + k.review_ignored) + '/' + k.diff_count + ' · 需人工 ' + k.need_human;
}

/* ================= 总览：KPI ================= */
function kpiCard(label, value, sub, tone, attrs) {
  return '<div class="kpi clickable ' + (tone || '') + '" ' + (attrs || '') + '><div class="kpi-label">' + label + '<span class="kpi-arrow">↗</span></div><div class="kpi-value">' + value + '</div><div class="kpi-sub">' + sub + '</div></div>';
}

function renderKpis(ov) {
  const k = ov.kpi;
  $('#kpis').innerHTML = [
    kpiCard('GMV（CNY）', fmtMoney(k.gmv), '去重后 ' + k.orders + ' 单 · 3 个平台', 'info', 'data-act="go" data-view="rules"'),
    kpiCard('净结算（CNY）', fmtMoney(k.net_settlement), '成交 − 佣金 − 推广 − 退款', '', 'data-act="go" data-view="rules"'),
    kpiCard('毛利 / 毛利率', fmtMoney(k.gross_profit), '毛利率 ' + fmtPct(k.gross_margin) + ' · 含运费成本', '', 'data-act="go" data-view="rules"'),
    kpiCard('对账差异', k.diff_count + ' 笔', '差异金额 ' + fmtMoney(k.diff_amount_cny), 'warn', 'data-act="go" data-view="diffs" data-reset="1"'),
    kpiCard('对账一致率', fmtPct(k.match_rate), k.matched_orders + ' / ' + k.orders + ' 单无差异', 'good', 'data-act="go" data-view="diffs" data-reset="1"'),
    kpiCard('数据质量', k.rejected_rows + ' 拒收 · ' + k.dup_rows + ' 重复', '原始 ' + k.raw_rows + ' 行 → 清洗 ' + k.clean_rows + ' 行', '', 'data-act="go" data-view="etl"'),
  ].join('');
}

/* ================= 总览：SVG 图表（带悬浮提示 + 点击联动） ================= */
function chartDaily(data, metric) {
  if (!data || !data.length) return '<div class="empty">暂无数据</div>';
  const W = 640, H = 240, L = 56, R = 14, T = 14, B = 34;
  const pw = W - L - R, ph = H - T - B;
  const xs = (i) => (data.length === 1 ? L + pw / 2 : L + pw * i / (data.length - 1));
  let s = '';
  const xLabels = () => {
    const step = Math.max(1, Math.ceil(data.length / 8));
    let out = '';
    data.forEach((d, i) => {
      if (i % step === 0 || i === data.length - 1) out += '<text x="' + xs(i).toFixed(1) + '" y="' + (T + ph + 20) + '" text-anchor="middle" class="ax">' + d.date.slice(5) + '</text>';
    });
    return out;
  };
  if (metric === 'orders') {
    const max = niceMax(Math.max.apply(null, data.map((d) => d.orders).concat([1])) * 1.15);
    const ys = (v) => T + ph - ph * v / max;
    for (let k = 0; k <= 4; k++) {
      const y = T + ph * k / 4, val = max * (1 - k / 4);
      s += '<line x1="' + L + '" y1="' + y + '" x2="' + (W - R) + '" y2="' + y + '" stroke="#eef2f7"/>';
      s += '<text x="' + (L - 8) + '" y="' + (y + 4) + '" text-anchor="end" class="ax">' + Math.round(val) + '</text>';
    }
    const bw = Math.min(22, pw / data.length * 0.56);
    data.forEach((d, i) => {
      const x = xs(i) - bw / 2, y = ys(d.orders), h = Math.max(1, T + ph - y);
      const tip = d.date + '\n订单量 ' + d.orders + ' 单\nGMV ' + fmtMoney(d.gmv) + '\n净结算 ' + fmtMoney(d.net_settlement);
      s += '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="3" fill="#6366f1" opacity="0.88" data-tip="' + esc(tip) + '"/>';
    });
    s += xLabels();
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img">' + s + '</svg>';
  }
  const max = niceMax(Math.max.apply(null, data.map((d) => Math.max(d.gmv, d.net_settlement))) * 1.06);
  const ys = (v) => T + ph - ph * v / max;
  for (let k = 0; k <= 4; k++) {
    const y = T + ph * k / 4, val = max * (1 - k / 4);
    s += '<line x1="' + L + '" y1="' + y + '" x2="' + (W - R) + '" y2="' + y + '" stroke="#eef2f7" stroke-width="1"/>';
    s += '<text x="' + (L - 8) + '" y="' + (y + 4) + '" text-anchor="end" class="ax">' + fmtWan(val) + '</text>';
  }
  const gPts = data.map((d, i) => xs(i).toFixed(1) + ',' + ys(d.gmv).toFixed(1)).join(' ');
  const nPts = data.map((d, i) => xs(i).toFixed(1) + ',' + ys(d.net_settlement).toFixed(1)).join(' ');
  let area = 'M' + xs(0).toFixed(1) + ',' + (T + ph);
  data.forEach((d, i) => { area += ' L' + xs(i).toFixed(1) + ',' + ys(d.gmv).toFixed(1); });
  area += ' L' + xs(data.length - 1).toFixed(1) + ',' + (T + ph) + ' Z';
  s += '<path d="' + area + '" fill="#2563eb" opacity="0.08"/>';
  s += '<polyline points="' + gPts + '" fill="none" stroke="#2563eb" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>';
  s += '<polyline points="' + nPts + '" fill="none" stroke="#0d9488" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>';
  data.forEach((d, i) => {
    const tip = d.date + '\nGMV  ' + fmtMoney(d.gmv) + '\n净结算 ' + fmtMoney(d.net_settlement) + '\n订单 ' + d.orders + ' 单';
    s += '<circle cx="' + xs(i).toFixed(1) + '" cy="' + ys(d.gmv).toFixed(1) + '" r="3" fill="#2563eb" data-tip="' + esc(tip) + '"/>';
    s += '<circle cx="' + xs(i).toFixed(1) + '" cy="' + ys(d.net_settlement).toFixed(1) + '" r="2.6" fill="#0d9488" data-tip="' + esc(tip) + '"/>';
  });
  s += xLabels();
  return '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img">' + s + '</svg>';
}

function chartPlatform(ps) {
  if (!ps || !ps.length) return '<div class="empty">暂无数据</div>';
  const W = 640, H = 240, L = 56, R = 14, T = 22, B = 46;
  const pw = W - L - R, ph = H - T - B;
  const max = niceMax(Math.max.apply(null, ps.map((p) => Math.max(p.gmv, p.net_settlement))) * 1.08);
  const ys = (v) => T + ph - ph * v / max;
  let s = '';
  for (let k = 0; k <= 4; k++) {
    const y = T + ph * k / 4, val = max * (1 - k / 4);
    s += '<line x1="' + L + '" y1="' + y + '" x2="' + (W - R) + '" y2="' + y + '" stroke="#eef2f7"/>';
    s += '<text x="' + (L - 8) + '" y="' + (y + 4) + '" text-anchor="end" class="ax">' + fmtWan(val) + '</text>';
  }
  const gw = pw / ps.length, bw = 36, gap = 12;
  ps.forEach((p, i) => {
    const cx = L + gw * i + gw / 2;
    const x1 = cx - gap / 2 - bw, x2 = cx + gap / 2;
    const tip = (PLATFORM[p.platform] || p.platform) + '\nGMV ' + fmtMoney(p.gmv) + '\n净结算 ' + fmtMoney(p.net_settlement) + '\n毛利 ' + fmtMoney(p.gross_profit) + '（' + fmtPct(p.gross_margin) + '）\n差异 ' + p.diff_count + ' 笔 · 一致率 ' + fmtPct(p.match_rate) + '\n点击 → 筛选该平台差异';
    s += '<g class="hit" data-act="go" data-view="diffs" data-platform="' + p.platform + '" data-tip="' + esc(tip) + '">';
    const y1 = ys(p.gmv), h1 = Math.max(1, T + ph - y1);
    s += '<rect x="' + x1 + '" y="' + y1.toFixed(1) + '" width="' + bw + '" height="' + h1.toFixed(1) + '" rx="4" fill="#2563eb"/>';
    s += '<text x="' + (x1 + bw / 2) + '" y="' + (y1 - 6).toFixed(1) + '" text-anchor="middle" class="val">' + fmtWan(p.gmv) + '</text>';
    const y2 = ys(p.net_settlement), h2 = Math.max(1, T + ph - y2);
    s += '<rect x="' + x2 + '" y="' + y2.toFixed(1) + '" width="' + bw + '" height="' + h2.toFixed(1) + '" rx="4" fill="#0d9488"/>';
    s += '<text x="' + (x2 + bw / 2) + '" y="' + (y2 - 6).toFixed(1) + '" text-anchor="middle" class="val">' + fmtWan(p.net_settlement) + '</text>';
    s += '<text x="' + cx + '" y="' + (T + ph + 20) + '" text-anchor="middle" class="axl">' + (PLATFORM[p.platform] || p.platform) + '</text>';
    s += '<text x="' + cx + '" y="' + (T + ph + 36) + '" text-anchor="middle" class="ax">' + p.orders + ' 单 · 差异 ' + p.diff_count + ' 笔</text>';
    s += '</g>';
  });
  return '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img">' + s + '</svg>';
}

function chartTypes(items) {
  if (!items || !items.length) return '<div class="empty">暂无数据</div>';
  const rowH = 29, top = 10, W = 640;
  const H = top * 2 + items.length * rowH;
  const total = items.reduce((s, i) => s + i.amount_cny, 0) || 1;
  const maxAmt = Math.max.apply(null, items.map((i) => i.amount_cny).concat([1]));
  const bx = 148, bw = 296, tx = bx + bw + 10;
  let s = '';
  items.forEach((it, idx) => {
    const meta = DIFF_TYPE[it.diff_type] || { label: it.diff_type, color: '#64748b', desc: '' };
    const y = top + idx * rowH;
    const w = Math.max(4, bw * it.amount_cny / maxAmt);
    const tip = meta.label + '\n' + it.count + ' 笔 · ' + fmtMoney(it.amount_cny) + '（占差异金额 ' + fmtPct(it.amount_cny / total) + '）\n' + (meta.desc || '') + '\n点击 → 在差异工作台筛选该类型';
    s += '<g class="hit" data-act="go" data-view="diffs" data-type="' + it.diff_type + '" data-tip="' + esc(tip) + '">';
    s += '<rect x="' + (bx - 120) + '" y="' + y + '" width="' + (W - bx + 112) + '" height="' + rowH + '" fill="transparent"/>';
    s += '<text x="' + (bx - 10) + '" y="' + (y + 16) + '" text-anchor="end" class="axl">' + esc(meta.label) + '</text>';
    s += '<rect x="' + bx + '" y="' + (y + 5) + '" width="' + bw + '" height="15" rx="4" fill="#f1f5f9"/>';
    s += '<rect x="' + bx + '" y="' + (y + 5) + '" width="' + w.toFixed(1) + '" height="15" rx="4" fill="' + meta.color + '"/>';
    s += '<text x="' + tx + '" y="' + (y + 17) + '" class="ax">' + it.count + ' 笔 · ' + fmtMoney(it.amount_cny) + '</text>';
    s += '</g>';
  });
  return '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img">' + s + '</svg>';
}

function renderCharts(ov) {
  $('#chartDaily').innerHTML = chartDaily(ov.daily, state.dailyMetric);
  $('#dailyLegend').innerHTML = state.dailyMetric === 'orders'
    ? '<span><i style="background:#6366f1"></i>每日订单量（去重后）</span>'
    : '<span><i style="background:#2563eb"></i>GMV</span><span><i style="background:#0d9488"></i>净结算</span><span class="hint">悬浮看单日明细</span>';
  $('#chartPlatform').innerHTML = chartPlatform(ov.platforms);
  $('#chartTypes').innerHTML = chartTypes(ov.diff_types);
}

/* ================= 总览：健康度 / 重点差异 ================= */
function renderHealth(ov) {
  const k = ov.kpi, ai = ov.ai;
  const r = 52, c = 2 * Math.PI * r;
  const rate = Math.max(0, Math.min(1, k.match_rate || 0));
  const ring = '<div class="ring-wrap"><svg width="128" height="128" viewBox="0 0 128 128">' +
    '<circle cx="64" cy="64" r="' + r + '" fill="none" stroke="#eef2f7" stroke-width="11"/>' +
    '<circle cx="64" cy="64" r="' + r + '" fill="none" stroke="#0d9488" stroke-width="11" stroke-linecap="round" stroke-dasharray="' + c.toFixed(1) + '" stroke-dashoffset="' + (c * (1 - rate)).toFixed(1) + '" transform="rotate(-90 64 64)"/>' +
    '</svg><div class="ring-center"><div class="ring-num">' + fmtPct(k.match_rate) + '</div><div class="ring-cap">对账一致率</div></div></div>';
  const rows = [
    ['#059669', '无差异订单', k.matched_orders + ' 单 / ' + k.orders + ' 单'],
    ['#dc2626', '差异订单', k.diff_count + ' 笔 · ' + fmtMoney(k.diff_amount_cny)],
    ['#d97706', '需人工复核', k.need_human + ' 笔'],
    ['#2563eb', '已确认 / 已忽略', k.review_confirmed + ' / ' + k.review_ignored],
  ].map((x) => '<div class="hrow"><span class="hl"><i style="background:' + x[0] + '"></i>' + x[1] + '</span><span class="hv">' + x[2] + '</span></div>').join('');
  const engine = ai.mode === 'llm'
    ? '<div class="engine"><span class="en-tag">大模型归因</span><span>' + esc(ai.model) + '</span><span>' + ai.llm_rows + '/' + k.diff_count + ' 条</span><span>' + ai.latency_ms + ' ms · 第 ' + ai.attempts + ' 次成功</span></div>'
    : '<div class="engine"><span class="en-tag">规则引擎</span><span>rule-engine</span><span>' + k.diff_count + ' 条规则兜底</span><span>' + (ai.available ? '可点「AI 归因」升级大模型' : '未配置 LLM_API_KEY') + '</span></div>';
  $('#healthPanel').innerHTML = '<div class="health">' + ring + '<div class="health-list">' + rows + '</div></div>' + engine;
}

function renderTopDiffs() {
  const top = state.diffs.slice().sort((a, b) => b.diff_amount_cny - a.diff_amount_cny).slice(0, 3);
  $('#topDiffs').innerHTML = top.map((d) => {
    const dt = DIFF_TYPE[d.diff_type] || { label: d.diff_type, color: '#64748b' };
    return '<div class="top-diff" data-act="open-diff" data-order="' + esc(d.order_no) + '">' +
      '<div class="td-main"><div class="td-title"><span class="mono">' + esc(d.order_no) + '</span>' +
      '<span class="chip" style="background:' + dt.color + '14;color:' + dt.color + '">' + esc(dt.label) + '</span>' +
      '<span class="chip chip-gray">' + esc(PLATFORM[d.platform] || d.platform) + '</span></div>' +
      '<div class="td-sub">' + esc(d.ai_root_cause || d.detail || '') + '</div></div>' +
      '<div class="td-amt">+' + fmtMoney(d.diff_amount_cny) + '</div><div class="td-arrow">›</div></div>';
  }).join('') || '<div class="empty">暂无差异</div>';
}

/* ================= 差异工作台 ================= */
function renderChips() {
  const counts = {};
  state.diffs.forEach((d) => { counts[d.diff_type] = (counts[d.diff_type] || 0) + 1; });
  const mk = (key, label, n, color) => '<button class="chip-btn' + (state.filter.type === key ? ' active' : '') + '" data-act="type-chip" data-type="' + key + '">' +
    (color ? '<span class="sw" style="background:' + color + '"></span>' : '') + esc(label) + '<b>' + n + '</b></button>';
  $('#typeChips').innerHTML = mk('', '全部', state.diffs.length, '') +
    Object.keys(DIFF_TYPE).map((k) => mk(k, DIFF_TYPE[k].label, counts[k] || 0, DIFF_TYPE[k].color)).join('');
}

function renderPlatformPills() {
  const items = [['', '全部平台', ''], ['tmall', '天猫', PLATFORM_COLOR.tmall], ['douyin', '抖音', PLATFORM_COLOR.douyin], ['amazon', '亚马逊', PLATFORM_COLOR.amazon]];
  $('#platformPills').innerHTML = items.map((x) => '<button class="pill' + (state.filter.platform === x[0] ? ' active' : '') + '" data-act="platform-pill" data-platform="' + x[0] + '">' +
    (x[2] ? '<i style="background:' + x[2] + '"></i>' : '') + x[1] + '</button>').join('');
}

function filteredDiffs() {
  const f = state.filter, q = (f.q || '').toLowerCase();
  let items = state.diffs.filter((d) =>
    (!f.type || d.diff_type === f.type) &&
    (!f.platform || d.platform === f.platform) &&
    (!f.needHuman || d.ai_need_human) &&
    (!f.status || (d.review_status || 'open') === f.status) &&
    (!q || String(d.order_no).toLowerCase().includes(q) || String(d.detail || '').toLowerCase().includes(q) || String(d.ai_root_cause || '').toLowerCase().includes(q))
  );
  const cmp = {
    amount_desc: (a, b) => b.diff_amount_cny - a.diff_amount_cny,
    amount_asc: (a, b) => a.diff_amount_cny - b.diff_amount_cny,
    conf_asc: (a, b) => (a.ai_confidence || 0) - (b.ai_confidence || 0),
    order_asc: (a, b) => String(a.order_no).localeCompare(String(b.order_no)),
  }[f.sort] || ((a, b) => b.diff_amount_cny - a.diff_amount_cny);
  return items.sort(cmp);
}

function renderDiffTable() {
  const items = filteredDiffs();
  const sum = items.reduce((s, d) => s + (d.diff_amount_cny || 0), 0);
  $('#diffSummary').innerHTML = '筛选结果 <b>' + items.length + '</b> / ' + state.diffs.length + ' 笔 · 金额合计 <b>' + fmtMoney(sum) + '</b>';
  const tbody = $('#diffBody');
  if (!items.length) { tbody.innerHTML = '<tr><td colspan="12" class="empty">没有匹配的差异，试试清空筛选条件</td></tr>'; return; }
  tbody.innerHTML = items.map((d) => {
    const dt = DIFF_TYPE[d.diff_type] || { label: d.diff_type, color: '#64748b' };
    const cat = CATEGORY[d.ai_category] || { label: d.ai_category || '—', color: '#64748b' };
    const rev = REVIEW[d.review_status || 'open'] || REVIEW.open;
    const sel = state.selected === d.order_no;
    return '<tr class="row-click' + (sel ? ' selected' : '') + '" data-act="open-diff" data-order="' + esc(d.order_no) + '">' +
      '<td class="mono">' + esc(d.order_no) + '</td>' +
      '<td><span class="plat"><i style="background:' + (PLATFORM_COLOR[d.platform] || '#64748b') + '"></i>' + esc(PLATFORM[d.platform] || d.platform) + '</span></td>' +
      '<td style="min-width:200px"><span class="chip" style="background:' + dt.color + '14;color:' + dt.color + '">' + esc(dt.label) + '</span><div class="cause">' + esc(d.detail || '') + '</div></td>' +
      '<td class="mono">' + esc(d.currency) + '</td>' +
      '<td class="num">' + fmtAmt(d.statement_amount, d.currency) + '</td>' +
      '<td class="num">' + fmtAmt(d.erp_amount, d.currency) + '</td>' +
      '<td class="num">' + fmtAmt(d.received_amount, d.currency) + '</td>' +
      '<td class="num"><span class="strong">+' + fmtMoney(d.diff_amount_cny) + '</span>' + (d.currency === 'USD' ? '<div class="mini">原币 +$' + fmt2(d.diff_amount) + '</div>' : '') + '</td>' +
      '<td class="ai-cell"><span class="chip" style="background:' + cat.color + '14;color:' + cat.color + '">' + esc(cat.label) + '</span><div class="cause">' + esc(d.ai_root_cause || '—') + '</div></td>' +
      '<td class="num">' + (d.ai_confidence == null ? '—' : Math.round(d.ai_confidence * 100) + '%') + '<div class="mini">' + (d.ai_mode === 'llm' ? 'LLM' : '规则') + '</div></td>' +
      '<td>' + (d.ai_need_human ? '<span class="chip chip-red">需人工</span>' : '<span class="chip chip-gray">自动</span>') + '</td>' +
      '<td><span class="chip ' + rev.cls + '">' + rev.label + '</span></td>' +
      '</tr>';
  }).join('');
}

function syncFilterInputs() {
  $('#fQ').value = state.filter.q || '';
  $('#fHuman').checked = !!state.filter.needHuman;
  $('#fStatus').value = state.filter.status || '';
  $('#fSort').value = state.filter.sort || 'amount_desc';
}

/* ================= 抽屉：订单 360° ================= */
function openDrawer(orderNo) {
  orderNo = String(orderNo || '').toUpperCase();
  state.selected = orderNo;
  $('#drawerMask').classList.add('show');
  $('#drawer').classList.add('open');
  $('#drawer').setAttribute('aria-hidden', 'false');
  renderDiffTable();
  loadOrder(orderNo, false);
}

function closeDrawer(opts) {
  opts = opts || {};
  state.selected = null;
  state.order = null;
  $('#drawerMask').classList.remove('show');
  $('#drawer').classList.remove('open');
  $('#drawer').setAttribute('aria-hidden', 'true');
  if (!opts.silent) renderDiffTable();
}

function drawerSkeleton(orderNo) {
  return '<div class="d-head"><div><div class="d-title">' + esc(orderNo) + '</div><div class="d-sub"><span class="sk" style="width:180px;display:inline-block"></span></div></div>' +
    '<button class="d-close" data-act="close-drawer" title="关闭 (Esc)">×</button></div>' +
    '<div class="d-section"><div class="sk" style="height:70px;margin-bottom:10px"></div><div class="sk" style="height:110px"></div></div>';
}

async function loadOrder(orderNo, silent) {
  const panel = $('#drawerPanel');
  if (!silent) panel.innerHTML = drawerSkeleton(orderNo);
  try {
    const data = await api('/api/order/' + encodeURIComponent(orderNo));
    if (state.selected !== orderNo) return;
    state.order = data;
    panel.innerHTML = drawerHtml(data);
  } catch (e) {
    if (!silent) {
      panel.innerHTML = '<div class="d-head"><div><div class="d-title">' + esc(orderNo) + '</div></div><button class="d-close" data-act="close-drawer">×</button></div>' +
        '<div class="d-section"><div class="empty">加载失败：' + esc(e.message) + '</div></div>';
    }
  }
}

function rawBox(r) {
  const cells = [
    ['order_no', r.order_no, isDirtyOrder(r.order_no)],
    ['statement_date', r.statement_date, false],
    ['sku', r.sku, false],
    ['qty', r.qty, String(r.qty == null ? '' : r.qty).trim() === '0'],
    ['gross_amount', r.gross_amount, hasSymbol(r.gross_amount)],
    ['commission', r.commission, hasSymbol(r.commission)],
    ['promo_fee', r.promo_fee, hasSymbol(r.promo_fee)],
    ['refund_amount', r.refund_amount, hasSymbol(r.refund_amount)],
    ['currency', r.currency, !['CNY', 'USD'].includes(String(r.currency || '').trim())],
  ];
  const parts = cells.map((c) => {
    let s = String(c[1] == null ? '' : c[1]);
    if (c[2] && s !== s.trim()) s = visibleSpace(s);
    return '<span class="k">' + c[0] + '</span> <span class="v' + (c[2] ? ' dirty' : '') + '">' + esc(s) + '</span>';
  });
  let lines = '';
  for (let i = 0; i < parts.length; i += 2) {
    lines += '<div>' + parts[i] + (parts[i + 1] ? '   ' + parts[i + 1] : '') + '</div>';
  }
  return '<div class="k" style="margin-bottom:3px"># 行 ' + r.row_no + ' · ' + esc(r.source_file || '') + '</div>' + lines;
}

function drawerHtml(data) {
  const d = data.diff, erp = data.erp, banks = data.banks || [], raw = data.raw || [], clean = data.clean || [];
  const dt = DIFF_TYPE[d.diff_type] || { label: data.diff_type_label, color: '#64748b' };
  const cat = CATEGORY[d.ai_category] || { label: d.ai_category || '—', color: '#64748b' };
  const rev = REVIEW[d.review_status || 'open'] || REVIEW.open;
  const ai = (state.overview && state.overview.ai) || {};
  const modelName = ai.mode === 'llm' ? ai.model : (ai.model_configured || 'deepseek-chat');
  const aiNote = d.ai_mode === 'llm'
    ? '模型 ' + esc(modelName) + ' · 输出经 Pydantic 校验'
    : '规则表兜底' + (ai.available ? ' · 点右上「AI 归因」可升级大模型' : ' · 未配置 LLM_API_KEY');
  const aiBusyNote = (state.aiBusy && d.ai_mode !== 'llm') ? ' <span class="hint">· 大模型归因中…</span>' : '';

  const amtBox = (label, val, sub, miss) => '<div class="amt-box' + (miss ? ' miss' : '') + '"><div class="al">' + label + '</div><div class="av">' + (miss ? '无记录' : val) + '</div><div class="as">' + sub + '</div></div>';

  const cleanTbl = clean.length
    ? '<table class="mini-tbl"><thead><tr><th>rn</th><th>订单号</th><th>日期</th><th>数量</th><th>成交</th><th>佣金</th><th>推广</th><th>退款</th><th>净结算</th><th>币种</th></tr></thead><tbody>' +
      clean.map((c) => '<tr><td>' + c.dup_rank + (c.dup_rank > 1 ? ' <span class="chip chip-warn">重复</span>' : '') + '</td><td class="mono">' + esc(c.order_no) + '</td><td>' + esc(c.statement_date) + '</td><td class="num">' + c.qty + '</td>' +
        '<td class="num">' + fmt2(c.gross_amount) + '</td><td class="num">' + fmt2(c.commission) + '</td><td class="num">' + fmt2(c.promo_fee) + '</td><td class="num">' + fmt2(c.refund_amount) + '</td>' +
        '<td class="num"><b>' + fmt2(c.net_settlement) + '</b></td><td>' + esc(c.currency) + '</td></tr>').join('') + '</tbody></table>'
    : '<div class="rawbox">空 · 该订单未进入清洗表</div>';

  const erpBlock = erp
    ? '<div class="kv"><div><dt>状态</dt><dd>' + esc(erp.order_status) + (erp.order_status === 'REFUNDED' ? ' <span class="chip chip-warn">已退款</span>' : '') + '</dd></div>' +
      '<div><dt>销售额</dt><dd>' + fmtAmt(erp.sale_amount, erp.currency) + '</dd></div>' +
      '<div><dt>成本</dt><dd>' + fmtAmt(erp.cost_amount, erp.currency) + '</dd></div>' +
      '<div><dt>运费</dt><dd>' + fmtAmt(erp.shipping_cost, erp.currency) + '</dd></div>' +
      '<div><dt>下单时间</dt><dd>' + esc(erp.order_time) + '</dd></div>' +
      '<div><dt>SKU × 数量</dt><dd>' + esc(erp.sku) + ' × ' + erp.qty + '</dd></div></div>'
    : '<div class="rawbox">ERP 中查无此单 · 疑似订单未回传 / 漏推（MISSING_IN_ERP）</div>';

  const bankBlock = banks.length
    ? '<table class="mini-tbl"><thead><tr><th>回款日</th><th>金额</th><th>币种</th><th>渠道</th></tr></thead><tbody>' +
      banks.map((b) => '<tr><td>' + esc(b.payout_date) + '</td><td class="num">' + fmt2(b.received_amount) + '</td><td>' + esc(b.currency) + '</td><td>' + esc(b.channel) + '</td></tr>').join('') + '</tbody></table>'
    : '<div class="rawbox">银行流水中无对应回款（MISSING_PAYOUT 场景）</div>';

  const revBtns = [
    ['confirmed', '✓ 确认差异', 'rev-confirmed'],
    ['processing', '◐ 标记处理中', 'rev-processing'],
    ['ignored', '○ 忽略', 'rev-ignored'],
    ['open', '↺ 重置待处理', 'rev-open'],
  ].map((x) => '<button class="rev-btn ' + x[2] + (rev === REVIEW[x[0]] ? ' active' : '') + '" data-act="review" data-order="' + esc(d.order_no) + '" data-status="' + x[0] + '">' + x[1] + '</button>').join('');

  return '' +
    '<div class="d-head"><div>' +
      '<div class="d-title">' + esc(d.order_no) + '</div>' +
      '<div class="d-sub"><span class="plat"><i style="background:' + (PLATFORM_COLOR[d.platform] || '#64748b') + '"></i>' + esc(data.platform_label) + '</span>' +
      '<span class="chip" style="background:' + dt.color + '14;color:' + dt.color + '">' + esc(data.diff_type_label) + '</span>' +
      '<span class="chip ' + rev.cls + '">' + rev.label + '</span>' +
      '<span class="chip chip-gray">差异 ' + esc(d.currency) + ' ' + fmt2(d.diff_amount) + '</span></div>' +
    '</div><button class="d-close" data-act="close-drawer" title="关闭 (Esc)">×</button></div>' +

    '<div class="d-section"><div class="d-sec-title">金额对账</div>' +
      '<div class="amt-grid">' +
        amtBox('平台净结算', fmtAmt(d.statement_amount, d.currency), '去重后账单净额', d.statement_amount == null) +
        amtBox('ERP 销售额', fmtAmt(d.erp_amount, d.currency), erp ? '状态 ' + esc(erp.order_status) : 'ERP 查无此单', d.erp_amount == null) +
        amtBox('银行回款', fmtAmt(d.received_amount, d.currency), banks.length ? esc(banks[0].channel) : '无回款流水', d.received_amount == null) +
      '</div>' +
      '<div class="diff-banner"><span class="db-l">' + esc(data.diff_type_label) + '</span><span class="db-v">+' + fmtMoney(d.diff_amount_cny) + '</span>' +
      '<span class="db-s">' + esc(d.detail || '') + (d.currency === 'USD' ? '（原币 +$' + fmt2(d.diff_amount) + ' × 7.10 汇率）' : '') + '</span></div>' +
    '</div>' +

    '<div class="d-section"><div class="d-sec-title">AI 归因' + aiBusyNote + '</div>' +
      '<div class="ai-card">' +
        '<div class="ai-top"><span class="chip" style="background:' + cat.color + '14;color:' + cat.color + '">' + esc(cat.label) + '</span>' +
        '<span class="chip ' + (d.ai_mode === 'llm' ? 'chip-purple' : 'chip-warn') + '">' + (d.ai_mode === 'llm' ? '大模型 · ' + esc(modelName) : '规则引擎兜底') + '</span>' +
        (d.ai_need_human ? '<span class="chip chip-red">需人工复核</span>' : '<span class="chip chip-gray">可自动处理</span>') +
        '<span class="ai-conf">置信度 <span class="conf-bar"><span class="conf-fill" style="width:' + Math.round((d.ai_confidence || 0) * 100) + '%"></span></span><b>' + (d.ai_confidence == null ? '—' : Math.round(d.ai_confidence * 100) + '%') + '</b></span></div>' +
        '<div class="ai-text"><b>根因：</b>' + esc(d.ai_root_cause || '—') + '</div>' +
        '<div class="ai-text"><b>建议动作：</b>' + esc(d.ai_action || '—') + '</div>' +
        '<div class="ai-meta"><span class="ai-note">' + aiNote + '</span></div>' +
      '</div>' +
    '</div>' +

    '<div class="d-section"><div class="d-sec-title">全链路追踪 · ODS → DWD → ERP / 银行 → ADS</div>' +
      '<div class="trace">' +
        '<div class="tstep"><div class="tdot">1</div><div class="tbody">' +
          '<div class="ttitle">ODS 原始行 <span class="tag">raw_statement</span><span class="tag">' + raw.length + ' 行</span><span class="tag">' + (raw.length ? '原样落地，未改一个字符' : '平台账单无记录') + '</span></div>' +
          (raw.length ? raw.map((r) => '<div class="rawbox" style="margin-top:7px">' + rawBox(r) + '</div>').join('') : '<div class="rawbox" style="margin-top:7px">空 · 该订单在平台账单中不存在（ERP_ONLY 场景）</div>') +
        '</div></div>' +
        '<div class="tstep"><div class="tdot">2</div><div class="tbody">' +
          '<div class="ttitle">DWD 清洗后 <span class="tag">clean_statements</span><span class="tag">' + clean.length + ' 行</span>' + (clean.some((c) => c.dup_rank > 1) ? '<span class="chip chip-warn">rn=2 → is_duplicate=1</span>' : '') + '</div>' +
          '<div style="margin-top:7px">' + cleanTbl + '</div>' +
        '</div></div>' +
        '<div class="tstep"><div class="tdot">3</div><div class="tbody">' +
          '<div class="ttitle">ERP 订单 &amp; 银行回款 <span class="tag">erp_orders / bank_settlements</span></div>' +
          '<div style="margin-top:7px">' + erpBlock + bankBlock + '</div>' +
        '</div></div>' +
        '<div class="tstep"><div class="tdot">4</div><div class="tbody">' +
          '<div class="ttitle">ADS 对账结论 <span class="tag">recon_diffs</span><span class="chip" style="background:' + dt.color + '14;color:' + dt.color + '">' + esc(data.diff_type_label) + '</span></div>' +
          '<div class="kv" style="margin-top:7px"><div class="full"><dt>判定依据</dt><dd>' + esc(d.detail || '') + '</dd></div>' +
          '<div><dt>差异金额</dt><dd>' + esc(d.currency) + ' ' + fmt2(d.diff_amount) + '</dd></div>' +
          '<div><dt>折算 CNY</dt><dd><b>' + fmtMoney(d.diff_amount_cny) + '</b></dd></div></div>' +
        '</div></div>' +
      '</div>' +
    '</div>' +

    '<div class="d-section"><div class="d-sec-title">人工确认 <span class="hint">AI 给建议，人做决定</span></div>' +
      '<div class="rev-actions">' + revBtns + '</div>' +
      '<div class="rev-note">' + (d.reviewed_at ? '最近更新：' + esc(d.reviewed_at) + '（' + rev.label + '）' : '尚未人工处理 · 默认「待处理」') + ' · 状态写入 recon_diffs.review_status；重新抽取 ETL 会重建差异快照（回到待处理）</div>' +
    '</div>';
}

async function setReview(orderNo, status) {
  try {
    await api('/api/diffs/' + encodeURIComponent(orderNo) + '/review', { method: 'POST', body: JSON.stringify({ status }) });
    await refresh();
    toast(orderNo + ' 已标记为「' + (REVIEW[status] || REVIEW.open).label + '」', 'ok', 2200);
  } catch (e) {
    toast('更新失败：' + e.message, 'err');
  }
}

/* ================= ETL 视图 ================= */
const STAGE_NAMES = ['抽取 ODS', '清洗 · 去重', '加载维表', '三方对账', '差异归因'];
const STAGE_UNITS = ['行', '行', '行', '笔差异', '条'];

function renderPipeline(ov) {
  const r = ov.latest_run, steps = r.steps || [];
  $('#pipeline').innerHTML = STAGE_NAMES.map((name, i) => {
    const st = steps[i] || { rows: 0, duration_ms: 0 };
    return '<div class="stage"><div class="stage-top"><span class="stage-idx">' + (i + 1) + '</span>' + name + '</div>' +
      '<div class="stage-rows">' + st.rows + '<small>' + STAGE_UNITS[i] + '</small></div>' +
      '<div class="stage-meta">' + st.duration_ms + ' ms' + (st.extra ? ' · ' + esc(st.extra) : '') + '</div></div>';
  }).join('');
  $('#pipelineMeta').textContent = 'run #' + r.seq + ' · ' + (TRIGGER[r.trigger] || r.trigger) + ' · 总耗时 ' + r.duration_ms + ' ms · ' + (r.started_at || '');
}

function renderRuns() {
  const rows = (state.runs || []).slice(0, 6).map((r) =>
    '<tr><td class="num">#' + r.seq + '</td><td>' + (TRIGGER[r.trigger] || esc(r.trigger)) + '</td>' +
    '<td class="mono">' + esc((r.started_at || '').slice(11)) + '</td><td class="num">' + r.duration_ms + ' ms</td>' +
    '<td class="num">' + r.raw_rows + ' → ' + r.clean_rows + '</td><td class="num">' + r.diff_count + ' 笔</td>' +
    '<td>' + (r.status === 'success' ? '<span class="chip chip-ok">成功</span>' : '<span class="chip chip-red">' + esc(r.status) + '</span>') + '</td></tr>'
  ).join('');
  $('#runHistory').innerHTML = '<table class="mini-table"><thead><tr><th class="num">#</th><th>触发</th><th>开始</th><th class="num">耗时</th><th class="num">原始 → 清洗</th><th class="num">差异</th><th>状态</th></tr></thead><tbody>' + rows + '</tbody></table>';
}

function renderRunSteps(ov) {
  const r = ov.latest_run, steps = r.steps || [];
  $('#runStepsMeta').textContent = '#' + r.seq + ' · ' + (TRIGGER[r.trigger] || r.trigger) + ' · ' + r.duration_ms + ' ms';
  $('#runSteps').innerHTML = steps.map((st, i) =>
    '<div class="step"><div class="step-dot">' + (i + 1) + '</div><div class="step-body">' +
    '<div class="step-title">' + esc(st.label) + '</div>' +
    '<div class="step-meta">' + esc(st.step) + ' · ' + st.rows + ' 行' + (st.extra ? ' · ' + esc(st.extra) : '') + '</div></div>' +
    '<div class="step-time">' + st.duration_ms + ' ms</div></div>'
  ).join('');
}

const EXP_PLATS = [['', '全部'], ['tmall', '天猫'], ['douyin', '抖音'], ['amazon', '亚马逊']];

function rawCell(v, dirty) {
  let s = String(v == null ? '' : v);
  if (dirty) {
    if (s !== s.trim()) s = visibleSpace(s);
    return '<td class="mono"><span class="dirty">' + esc(s) + '</span></td>';
  }
  return '<td class="mono">' + esc(s) + '</td>';
}

function renderExplorer() {
  const ex = state.explorer;
  if (!ex) return;
  $('#cntRaw').textContent = ex.counts.raw;
  $('#cntClean').textContent = ex.counts.clean;
  $('#cntRej').textContent = ex.counts.rejects;
  $$('#explorerSeg .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.exp.tab));
  $('#expPills').innerHTML = EXP_PLATS.map((x) => '<button class="pill' + (state.exp.platform === x[0] ? ' active' : '') + '" data-act="exp-pill" data-platform="' + x[0] + '">' + x[1] + '</button>').join('');

  const q = (state.exp.q || '').toLowerCase();
  const hit = (o) => !q || JSON.stringify(Object.values(o)).toLowerCase().includes(q);
  let html = '', legend = '';

  if (state.exp.tab === 'raw') {
    const rows = ex.raw.filter((r) => (!state.exp.platform || r.platform === state.exp.platform) && hit(r));
    html = '<table class="exp"><thead><tr><th>平台</th><th class="num">行号</th><th>订单号（原始）</th><th>结算日期（原始）</th><th>SKU</th><th class="num">数量</th><th class="num">成交金额</th><th class="num">佣金</th><th class="num">推广费</th><th class="num">退款</th><th>币种（原始）</th></tr></thead><tbody>' +
      rows.map((r) => '<tr>' +
        '<td><span class="plat"><i style="background:' + (PLATFORM_COLOR[r.platform] || '#64748b') + '"></i>' + (PLATFORM[r.platform] || r.platform) + '</span></td>' +
        '<td class="num">' + r.row_no + '</td>' +
        rawCell(r.order_no, isDirtyOrder(r.order_no)) +
        '<td class="mono">' + esc(r.statement_date) + '</td>' +
        '<td class="mono">' + esc(r.sku) + '</td>' +
        rawCell(r.qty, String(r.qty == null ? '' : r.qty).trim() === '0') +
        rawCell(r.gross_amount, hasSymbol(r.gross_amount)) +
        rawCell(r.commission, hasSymbol(r.commission)) +
        rawCell(r.promo_fee, hasSymbol(r.promo_fee)) +
        rawCell(r.refund_amount, hasSymbol(r.refund_amount)) +
        rawCell(r.currency, !['CNY', 'USD'].includes(String(r.currency || '').trim())) +
        '</tr>').join('') + '</tbody></table>';
    legend = '<span><i style="background:#fff7ed;border:1px solid #fdba74"></i>橙色 = 被清洗规则识别的「脏格式」：¥ / $ 符号、千分位、订单号大小写与首尾空格、币种别名（RMB / usd）、qty=0</span>' +
      '<span>共 ' + rows.length + ' 行（原始 87 行含 2 行将拒收 + 3 行重复结算）</span>';
  } else if (state.exp.tab === 'clean') {
    const rows = ex.clean.filter((r) => (!state.exp.platform || r.platform === state.exp.platform) && hit(r));
    html = '<table class="exp"><thead><tr><th>平台</th><th class="num">行号</th><th>订单号</th><th>结算日期</th><th>SKU</th><th class="num">数量</th><th class="num">成交</th><th class="num">佣金</th><th class="num">推广费</th><th class="num">退款</th><th class="num">净结算</th><th>币种</th><th class="num">rn</th></tr></thead><tbody>' +
      rows.map((r) => '<tr' + (r.dup_rank > 1 ? ' class="dup-row"' : '') + '>' +
        '<td><span class="plat"><i style="background:' + (PLATFORM_COLOR[r.platform] || '#64748b') + '"></i>' + (PLATFORM[r.platform] || r.platform) + '</span></td>' +
        '<td class="num">' + r.row_no + '</td><td class="mono">' + esc(r.order_no) + '</td><td class="mono">' + esc(r.statement_date) + '</td><td class="mono">' + esc(r.sku) + '</td>' +
        '<td class="num">' + r.qty + '</td><td class="num">' + fmt2(r.gross_amount) + '</td><td class="num">' + fmt2(r.commission) + '</td><td class="num">' + fmt2(r.promo_fee) + '</td>' +
        '<td class="num">' + fmt2(r.refund_amount) + '</td><td class="num"><b>' + fmt2(r.net_settlement) + '</b></td><td>' + esc(r.currency) + '</td><td class="num">' + r.dup_rank + '</td>' +
        '</tr>').join('') + '</tbody></table>';
    legend = '<span><i style="background:#fffbeb;border:1px solid #f59e0b"></i>黄色行 = 重复结算行（rn&gt;1 → is_duplicate=1）</span><span>共 ' + rows.length + ' 行（85 行 = 82 单去重后 + 3 行重复）· 金额已为纯数字、币种已归一为 CNY / USD</span>';
  } else {
    const rows = ex.rejects.filter((r) => hit(r));
    html = '<table class="exp"><thead><tr><th>来源文件</th><th class="num">行号</th><th>拒收原因</th><th>原始行（raw_json）</th></tr></thead><tbody>' +
      rows.map((r) => '<tr><td class="mono">' + esc(r.source_file) + '</td><td class="num">' + r.row_no + '</td><td class="rej-reason">' + esc(r.reason) + '</td><td class="mono" style="white-space:normal;max-width:420px;word-break:break-all;color:#64748b;font-size:11px">' + esc(r.raw_json) + '</td></tr>').join('') +
      '</tbody></table>';
    legend = '<span><i style="background:#fee2e2;border:1px solid #fca5a5"></i>校验失败的行不会进入 DWD，而是落入 raw_rejects 并保留原始行，便于回溯</span>';
  }
  $('#explorerWrap').innerHTML = html || '<div class="empty">没有匹配的行</div>';
  $('#explorerLegend').innerHTML = legend;
}

/* ================= 规则视图：SQL 现场执行 ================= */
function fmtCell(v) {
  if (v == null) return '—';
  if (typeof v === 'number') return (Math.abs(v) < 1 && v !== 0) ? v.toFixed(4) : v.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  return esc(v);
}

function sqlResultHtml(id) {
  const r = state.sqlRun[id];
  if (!r) return '<div class="hint">点右上「▶ 运行」，在 SQLite 里现场执行并返回结果表</div>';
  if (r.loading) return '<div class="sk" style="height:46px"></div>';
  if (r.error) return '<div class="rej-reason">执行失败：' + esc(r.error) + '</div>';
  const th = r.columns.map((c) => '<th>' + esc(c) + '</th>').join('');
  const body = r.rows.map((row) => '<tr>' + row.map((v) => '<td' + (typeof v === 'number' ? ' class="num"' : '') + '>' + fmtCell(v) + '</td>').join('') + '</tr>').join('');
  return '<div class="res-meta"><span class="chip chip-ok">' + r.row_count + ' 行</span><span>' + r.elapsed_ms + ' ms</span><span class="hint">' + esc(r.title) + '</span></div>' +
    '<div class="tableWrap"><table class="mini-table"><thead><tr>' + th + '</tr></thead><tbody>' + body + '</tbody></table></div>';
}

function renderSqlPanel() {
  $('#sqlPanel').innerHTML = (state.sql || []).map((it) =>
    '<div class="sql-card"><div class="sql-head"><span class="t">' + esc(it.title) + '</span>' +
    '<button class="btn btn-soft btn-sm" data-act="sql-run" data-sql="' + esc(it.id) + '">▶ 运行</button></div>' +
    '<pre>' + esc(it.sql) + '</pre>' +
    '<details><summary>只读校验 SQL（点「运行」实际执行的就是这条 SELECT）</summary><pre>' + esc(it.audit_sql) + '</pre></details>' +
    '<div class="sql-result" id="sqlRes-' + esc(it.id) + '">' + sqlResultHtml(it.id) + '</div></div>'
  ).join('');
}

async function runSql(id) {
  state.sqlRun[id] = { loading: true };
  const box = document.getElementById('sqlRes-' + id);
  if (box) box.innerHTML = sqlResultHtml(id);
  try {
    const res = await api('/api/sql/run', { method: 'POST', body: JSON.stringify({ id }) });
    state.sqlRun[id] = res;
  } catch (e) {
    state.sqlRun[id] = { error: e.message };
  }
  const box2 = document.getElementById('sqlRes-' + id);
  if (box2) box2.innerHTML = sqlResultHtml(id);
}

/* ================= n8n 控制台 ================= */
function logN8n(html) {
  const t = new Date().toTimeString().slice(0, 8);
  state.webhookLogs.push('<span class="dim">[' + t + ']</span> ' + html);
  if (state.webhookLogs.length > 40) state.webhookLogs.shift();
  const el = $('#n8nLog');
  if (el) { el.innerHTML = state.webhookLogs.join('\n'); el.scrollTop = el.scrollHeight; }
}

/* ================= ETL 运行（带流水线动画） ================= */
function openEtlModal() {
  $('#etlStages').innerHTML = STAGE_NAMES.map((name, i) =>
    '<div class="m-stage"><div class="m-idx"><span>' + (i + 1) + '</span></div><div class="m-label">' + name + '</div><div class="m-meta">等待中</div></div>').join('');
  $('#etlSummary').innerHTML = '&nbsp;';
  $('#etlModalTitle').textContent = 'ETL 全链路运行中';
  $('#btnEtlModalClose').style.display = 'none';
  $('#etlModal').classList.add('show');
}
function closeEtlModal() { $('#etlModal').classList.remove('show'); }

async function animateEtlModal(run) {
  const rows = $$('#etlStages .m-stage');
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i], st = (run.steps || [])[i] || { rows: '-', duration_ms: 0 };
    row.classList.add('active');
    await sleep(i === 0 ? 160 : 230);
    row.classList.remove('active');
    row.classList.add('done');
    row.querySelector('.m-idx').innerHTML = '<span>✓</span>';
    row.querySelector('.m-meta').textContent = st.rows + ' 行 · ' + st.duration_ms + ' ms' + (st.extra ? ' · ' + st.extra : '');
  }
  $('#etlSummary').innerHTML = '完成 · <b>' + run.raw_rows + '</b> 行原始 → <b>' + run.clean_rows + '</b> 行清洗（拒收 <b>' + run.rejected_rows + '</b> · 重复 <b>' + run.dup_rows + '</b>）→ <b>' + run.diff_count + '</b> 笔差异（<b>' + fmtMoney(run.diff_amount_cny) + '</b>）· 总耗时 <b>' + run.duration_ms + ' ms</b> · 引擎：SQLite 窗口函数 + LEFT JOIN 反连接';
  $('#etlModalTitle').textContent = 'ETL 完成 ✓';
  $('#btnEtlModalClose').style.display = '';
}

async function runEtl() {
  if (state.busy) return;
  state.busy = 'etl';
  setBtn($('#btnEtl'), true, '核算中…');
  openEtlModal();
  try {
    const res = await api('/api/etl/run', { method: 'POST' });
    await animateEtlModal(res.run);
    await refresh();
    await sleep(620);
    closeEtlModal();
    const ov = state.overview;
    if (ov && ov.ai && ov.ai.available) {
      await runAi({ silent: false });
    } else {
      toast('ETL 完成（规则引擎归因）· 未配置 LLM_API_KEY，可配置 Key 后展示大模型归因', 'warn', 4200);
    }
  } catch (e) {
    closeEtlModal();
    toast('ETL 失败：' + e.message, 'err', 6000);
  } finally {
    state.busy = '';
    setBtn($('#btnEtl'), false);
    renderBadges(state.overview);
  }
}

/* ================= AI 归因 ================= */
async function runAi(opts) {
  opts = opts || {};
  if (state.aiBusy) return;
  state.aiBusy = true;
  renderBadges(state.overview);
  if (state.selected) loadOrder(state.selected, true);
  try {
    const res = await api('/api/ai/attribute', { method: 'POST' });
    const a = res.ai;
    await refresh();
    if (a.mode === 'llm') {
      toast('AI 归因完成 · ' + a.model + ' · ' + a.updated + '/' + a.diffs + ' 条' + (a.fallback_filled ? '（' + a.fallback_filled + ' 条规则补齐）' : '') + ' · ' + a.latency_ms + ' ms · 第 ' + a.attempts + ' 次调用成功', 'ok', 4200);
    } else if (a.ai_available) {
      toast('大模型调用失败（已重试 ' + a.attempts + ' 次），已自动降级规则引擎：' + (a.error || ''), 'warn', 6000);
    } else if (!opts.silent) {
      toast('未配置 LLM_API_KEY，已使用规则引擎归因', 'warn', 3200);
    }
  } catch (e) {
    toast('AI 归因失败：' + e.message, 'err');
  } finally {
    state.aiBusy = false;
    renderBadges(state.overview);
    if (state.selected) loadOrder(state.selected, true);
  }
}

/* ================= n8n Webhook 模拟 ================= */
async function runWebhook() {
  if (state.busy) return;
  state.busy = 'webhook';
  setBtn($('#btnWebhook'), true, '触发中…');
  logN8n('<span class="hi">Webhook 触发</span> POST /recon-trigger → HTTP Request → POST /api/webhook/n8n <span class="dim">{"event":"etl.run","source":"n8n"}</span>');
  try {
    const res = await api('/api/webhook/n8n', { method: 'POST', body: JSON.stringify({ event: 'etl.run', source: 'n8n' }) });
    const r = res.run;
    logN8n('<span class="ok">200 OK</span> · event=etl.run · diff_count=' + r.diff_count + ' · diff_amount_cny=' + r.diff_amount_cny + ' · ETL ' + r.duration_ms + ' ms（run #' + r.seq + '）');
    if (res.ai) {
      logN8n(res.ai.mode === 'llm'
        ? '<span class="ok">ai.attribute → llm</span> · ' + esc(res.ai.model) + ' · ' + res.ai.updated + '/' + res.ai.diffs + ' 条 · ' + res.ai.latency_ms + ' ms'
        : '<span class="warn">ai.attribute → rule</span> · 规则兜底 ' + res.ai.fallback_filled + ' 条（' + esc(res.ai.error || '') + '）');
    }
    logN8n('<span class="ok">IF diff_count &gt; 0 → true</span> → Set 汇总通知：<span class="hi">差异 ' + r.diff_count + ' 笔，金额 ' + fmtMoney(r.diff_amount_cny) + '，请财务复核</span>');
    await refresh();
    toast('n8n Webhook 已触发全链路 · 差异 ' + r.diff_count + ' 笔 · ETL ' + r.duration_ms + ' ms' + (res.ai && res.ai.mode === 'llm' ? ' · AI 归因 ' + res.ai.latency_ms + ' ms' : ''), 'ok', 4200);
  } catch (e) {
    logN8n('<span class="warn">请求失败</span> · ' + esc(e.message));
    toast('Webhook 调用失败：' + e.message, 'err');
  } finally {
    state.busy = '';
    setBtn($('#btnWebhook'), false);
    renderBadges(state.overview);
  }
}

/* ================= 演示导览 ================= */
const TOUR = [
  { view: 'overview', target: '#kpis', title: '① 全景：6 个指标看懂本期对账',
    text: 'GMV ¥463,759.10 → 净结算 ¥423,185.02（成交−佣金−推广−退款）→ 毛利 ¥93,037.85（22.0%）；差异 16 笔 ¥85,930.59；一致率 81.7%（67/82）；数据质量：87 行原始里拒收 2 行、重复 3 行。卡片都能点：差异/一致率跳差异工作台，数据质量跳 ETL。' },
  { view: 'overview', target: '#chartDaily', title: '② 趋势可切换 + 平台盘面可点击',
    text: '左边每天 GMV 与净结算两条线（右上切换「订单量」），悬浮看单日明细；右边三个平台 GMV vs 净结算——点任意平台柱条，直接跳到差异工作台并按该平台筛选（联动）。' },
  { view: 'overview', target: '#healthPanel', title: '③ 对账健康度 + 本期重点差异',
    text: '一致率环形图；需人工复核、已确认 / 已忽略的实时计数；当前 AI 引擎是「大模型」还是「规则」、耗时、第几次成功，都摆在卡片里。右边是金额 Top3 的重点差异，点击直接下钻。' },
  { view: 'diffs', target: '#diffTableWrap', title: '④ 差异工作台：7 类差异逐笔可筛',
    text: '顶部：差异类型 chips（带笔数）、平台、仅需人工、处理状态、搜索、4 种排序。表格每行是一条差异：平台净结算 / ERP / 银行回款 / 差异金额（原币+CNY）/ AI 归因 / 置信度 / 是否需人工 / 处理状态。点任意行 → 订单 360°。' },
  { view: 'diffs', target: '#drawerPanel', title: '⑤ 订单 360°：一条差异的完整证据链',
    text: 'TM-1003 重复结算：上面是金额对账（平台净结算 ¥12,830.81 含重复行 / ERP / 银行回款 / 差异 +¥854.05）；中间 AI 归因（类别、根因、置信度条、建议动作、模型来源）；下面是 ODS 原始行（¥ 千分位原样）→ DWD 清洗后（rn=1、rn=2 两行）→ ERP 与银行回款 → ADS 结论；最底部可「确认 / 处理中 / 忽略」，把人工复核闭环走完。',
    before: () => { openDrawer('TM-1003'); } },
  { view: 'diffs', target: '#badgeAi', title: '⑥ AI 归因：有护栏的大模型',
    text: '大模型只输出 JSON：Pydantic 强校验（6 类枚举、置信度 0~1、长度约束）→ 最多 3 次重试 → 缺 Key 或全失败自动降级规则引擎 → 漏返回条目规则补齐 → 每次归因写 ai_runs 审计（模型 / 模式 / 尝试次数 / 耗时 / 错误）。点右上「AI 归因」可现场重跑（约 3–6 秒）。',
    before: () => { closeDrawer({ silent: true }); } },
  { view: 'etl', target: '#pipeline', title: '⑦ ETL 流水线 + 清洗前后对比',
    text: '五步：抽取 87 行 → 清洗 85 行（拒收 2 · 重复 3）→ 加载 ERP 81 + 回款 79 → 对账 16 笔差异 → 归因占位，全程几十毫秒。下面的数据浏览切「ODS 原始 / DWD 清洗后 / 拒收」：橙色就是被清洗规则识别出的脏格式，黄色行是重复结算的 rn=2；点右上「重新抽取 & 核算」会播放流水线动画。' },
  { view: 'rules', target: '#sqlCard', title: '⑧ SQL 不是贴图：点「运行」现场执行',
    text: '去重（ROW_NUMBER）、反连接（LEFT JOIN … IS NULL）、指标聚合都在 SQLite 里真实执行；卡片上方是 ETL 实际执行的语句，点「▶ 运行」会用只读校验查询现场跑出结果表（3 / 15 / 1 / 3 行）。' },
  { view: 'rules', target: '#n8nCard', title: '⑨ n8n / Webhook 自动化对接',
    text: 'n8n 工作流：Webhook → HTTP Request（Retry 3 次 × 2s）→ IF diff_count > 0 → Set 通知模板。页面右上「模拟 n8n Webhook」走的是同一个入口，右边控制台会回放每一步（200 OK → ai.attribute → IF → 通知）。' },
  { view: 'overview', target: null, title: '⑩ 收尾话术：真实落地怎么换',
    text: 'seed 换成平台账单文件 / API；SQLite 换 PostgreSQL（明细）+ ClickHouse（分析）；调度用 Airflow / DolphinScheduler / n8n；清洗规则按平台字段映射配置化；模型接口不变。点「完成」或按 Esc 退出导览。' },
];

function clearTourHl() { $$('.tour-hl').forEach((el) => el.classList.remove('tour-hl')); }

function startTour() {
  state.tour = { active: true, idx: 0 };
  applyTour();
}

function endTour() {
  state.tour.active = false;
  clearTourHl();
  $('#tourCard').classList.remove('show');
  $('#tourCard').innerHTML = '';
}

function applyTour() {
  const step = TOUR[state.tour.idx];
  clearTourHl();
  try { if (step.before) step.before(); } catch (e) { /* ignore */ }
  if (state.view !== step.view) setView(step.view);
  $('#tourCard').classList.remove('show');
  setTimeout(() => {
    if (!state.tour.active) return;
    const el = step.target ? document.querySelector(step.target) : null;
    if (el) {
      el.classList.add('tour-hl');
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } else {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
    const dots = TOUR.map((_, i) => '<i class="' + (i === state.tour.idx ? 'on' : '') + '"></i>').join('');
    const last = state.tour.idx === TOUR.length - 1;
    $('#tourCard').innerHTML =
      '<div class="tour-top"><span class="tour-step">演示导览 ' + (state.tour.idx + 1) + ' / ' + TOUR.length + '</span><span class="tour-dots">' + dots + '</span></div>' +
      '<div class="tour-title">' + esc(step.title) + '</div>' +
      '<div class="tour-text">' + esc(step.text) + '</div>' +
      '<div class="tour-actions">' +
        '<button class="tour-btn ghost" data-act="tour-prev"' + (state.tour.idx === 0 ? ' disabled style="opacity:.35"' : '') + '>上一步</button>' +
        '<button class="tour-btn primary" data-act="tour-next">' + (last ? '完成导览 ✓' : '下一步 →') + '</button>' +
        '<button class="tour-btn danger" data-act="tour-end">退出 Esc</button>' +
      '</div>';
    $('#tourCard').classList.add('show');
  }, 190);
}

function tourNext() {
  if (state.tour.idx >= TOUR.length - 1) { endTour(); toast('导览结束 · 接下来自由发挥，面试顺利', 'ok', 3000); return; }
  state.tour.idx += 1;
  applyTour();
}
function tourPrev() { if (state.tour.idx > 0) { state.tour.idx -= 1; applyTour(); } }

/* ================= 汇总渲染 / 数据刷新 ================= */
function renderAll() {
  const ov = state.overview;
  if (!ov || ov.empty) return;
  renderBadges(ov);
  renderKpis(ov);
  renderCharts(ov);
  renderHealth(ov);
  renderTopDiffs();
  renderChips();
  renderPlatformPills();
  renderDiffTable();
  renderPipeline(ov);
  renderExplorer();
  renderRuns();
  renderRunSteps(ov);
  $('#navDiffBadge').textContent = ov.kpi.diff_count;
}

async function refresh() {
  const res = await Promise.all([api('/api/overview'), api('/api/diffs'), api('/api/runs'), api('/api/explorer')]);
  const ov = res[0];
  if (!ov || ov.empty) { toast('尚未执行 ETL，请点击「重新抽取 & 核算」', 'warn'); return; }
  state.overview = ov;
  state.diffs = res[1].items || [];
  state.runs = res[2].items || [];
  state.explorer = res[3];
  renderAll();
  if (state.selected) loadOrder(state.selected, true);
  if (ov.ai && ov.ai.available && ov.ai.mode !== 'llm' && !state.autoAiDone && !state.aiBusy) {
    state.autoAiDone = true;
    setTimeout(() => { runAi({ silent: true }); }, 120);
  }
}

/* ================= 事件绑定 ================= */
function bindStatic() {
  $('#btnEtl').addEventListener('click', runEtl);
  $('#btnAi').addEventListener('click', () => runAi({ silent: false }));
  $('#btnWebhook').addEventListener('click', runWebhook);
  $('#btnTour').addEventListener('click', () => {
    if (state.tour.active) endTour(); else startTour();
  });
  $('#btnEtlModalClose').addEventListener('click', closeEtlModal);
  $('#drawerMask').addEventListener('click', () => closeDrawer());

  // 每日趋势 metric 切换
  $$('#dailySeg .seg-btn').forEach((btn) => btn.addEventListener('click', () => {
    state.dailyMetric = btn.dataset.metric;
    $$('#dailySeg .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    if (state.overview) renderCharts(state.overview);
  }));

  // 数据浏览 tab
  $$('#explorerSeg .seg-btn').forEach((btn) => btn.addEventListener('click', () => {
    state.exp.tab = btn.dataset.tab;
    renderExplorer();
  }));
  $('#expQ').addEventListener('input', (e) => { state.exp.q = e.target.value.trim(); renderExplorer(); });

  // 差异工作台筛选
  $('#fQ').addEventListener('input', (e) => { state.filter.q = e.target.value.trim(); renderDiffTable(); });
  $('#fHuman').addEventListener('change', (e) => { state.filter.needHuman = e.target.checked; renderDiffTable(); });
  $('#fStatus').addEventListener('change', (e) => { state.filter.status = e.target.value; renderDiffTable(); });
  $('#fSort').addEventListener('change', (e) => { state.filter.sort = e.target.value; renderDiffTable(); });

  // Esc
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if ($('#etlModal').classList.contains('show')) { closeEtlModal(); return; }
    if (state.tour.active) { endTour(); return; }
    if ($('#drawer').classList.contains('open')) closeDrawer();
  });
}

function bindDelegation() {
  document.addEventListener('click', (e) => {
    const el = e.target.closest ? e.target.closest('[data-act]') : null;
    if (!el) return;
    const act = el.dataset.act;
    if (act === 'go') {
      if (el.dataset.reset === '1') {
        state.filter.type = ''; state.filter.platform = ''; state.filter.q = ''; state.filter.needHuman = false; state.filter.status = ''; state.filter.sort = 'amount_desc';
        syncFilterInputs();
      } else {
        if (el.dataset.type !== undefined) state.filter.type = el.dataset.type;
        if (el.dataset.platform !== undefined) state.filter.platform = el.dataset.platform;
      }
      renderChips(); renderPlatformPills(); renderDiffTable();
      const view = el.dataset.view || 'overview';
      if (state.view !== view) { setView(view); history.replaceState(null, '', '#/' + view); window.scrollTo({ top: 0, behavior: 'smooth' }); }
      else window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    if (act === 'open-diff') { openDrawer(el.dataset.order); return; }
    if (act === 'close-drawer') { closeDrawer(); return; }
    if (act === 'type-chip') { state.filter.type = el.dataset.type || ''; renderChips(); renderDiffTable(); return; }
    if (act === 'platform-pill') { state.filter.platform = el.dataset.platform || ''; renderPlatformPills(); renderDiffTable(); return; }
    if (act === 'exp-pill') { state.exp.platform = el.dataset.platform || ''; renderExplorer(); return; }
    if (act === 'review') { setReview(el.dataset.order, el.dataset.status); return; }
    if (act === 'sql-run') { runSql(el.dataset.sql); return; }
    if (act === 'tour-next') { tourNext(); return; }
    if (act === 'tour-prev') { tourPrev(); return; }
    if (act === 'tour-end') { endTour(); return; }
  });

  // 悬浮提示
  const tip = $('#tip');
  document.addEventListener('mouseover', (e) => {
    const t = e.target.closest ? e.target.closest('[data-tip]') : null;
    if (!t) return;
    tip.textContent = t.getAttribute('data-tip');
    tip.classList.add('show');
  });
  document.addEventListener('mousemove', (e) => {
    if (!tip.classList.contains('show')) return;
    const pad = 14, r = tip.getBoundingClientRect();
    let x = e.clientX + pad, y = e.clientY + pad;
    if (x + r.width > window.innerWidth - 8) x = e.clientX - r.width - pad;
    if (y + r.height > window.innerHeight - 8) y = e.clientY - r.height - pad;
    tip.style.left = x + 'px';
    tip.style.top = y + 'px';
  });
  document.addEventListener('mouseout', (e) => {
    const t = e.target.closest ? e.target.closest('[data-tip]') : null;
    if (t) tip.classList.remove('show');
  });
  window.addEventListener('scroll', () => tip.classList.remove('show'), { passive: true });
}

/* ================= 启动 ================= */
async function init() {
  bindStatic();
  bindDelegation();
  window.addEventListener('hashchange', onRoute);
  try {
    const sql = await api('/api/sql');
    state.sql = sql.items || [];
    renderSqlPanel();
    await refresh();
    onRoute();
  } catch (e) {
    toast('加载失败：' + e.message, 'err', 6000);
  }
}

document.addEventListener('DOMContentLoaded', init);
