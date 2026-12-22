/* 驾驶舱：KPI / 趋势 / AI 简报 / 平台 / 店铺 / 差异类型 / 重点差异 / 健康度 */
(function () {
  'use strict';
  const A = window.App;
  const { $, $$, esc, fmtMoney, fmtPct, fmtInt, fmtWan, niceMax, deltaChip } = A;

  A.mountNav('dashboard');
  A.onRefresh(load);
  $('#briefOrb').innerHTML = A.SPARK;

  const state = { ov: null, diffs: [], metric: 'amount', briefing: false };
  const BRIEF_KEY = 'ecom_brief_v3';

  /* ---------------- 数据加载 ---------------- */
  async function load() {
    const res = await Promise.all([A.api('/api/overview'), A.api('/api/diffs')]);
    const ov = res[0];
    if (!ov || ov.empty) { A.toast('尚未执行 ETL，请点击右上角「重新抽取」', 'warn'); return; }
    state.ov = ov;
    state.diffs = res[1].items || [];
    A.fillTopbar(ov);
    A.guard($('#btnExportDash'), 'export');
    $('#pageSub').textContent = '星城影像器材 · 3 平台 5 家店铺 · 结算周期 ' + ov.date_range.min_date + ' ~ ' + ov.date_range.max_date + '（含双 12 大促）';
    renderKpis(ov);
    renderCharts(ov);
    renderPlatforms(ov);
    renderStores(ov);
    renderTopDiffs();
    renderHealth(ov);
    loadBrief(ov);
    A.autoUpgradeAi(ov);
  }

  /* ---------------- KPI ---------------- */
  function renderKpis(ov) {
    const k = ov.kpi;
    const card = (cls, href, label, value, sub) =>
      '<a class="kpi ' + cls + '" href="' + href + '"><div class="kpi-label">' + label + '</div><div class="kpi-value">' + value + '</div><div class="kpi-sub">' + sub + '</div></a>';
    $('#kpis').innerHTML = [
      card('info', '/statements', 'GMV（CNY）', fmtMoney(k.gmv), deltaChip(k.gmv_wow) + '<span>近 6 日 · ' + k.orders + ' 单</span>'),
      card('', '/statements', '净结算（CNY）', fmtMoney(k.net_settlement), '成交 − 佣金 − 推广 − 退款'),
      card('', '/statements', '毛利 / 毛利率', fmtMoney(k.gross_profit), '毛利率 ' + fmtPct(k.gross_margin) + ' · 含运费成本'),
      card('warn', '/recon', '对账差异', k.diff_count + ' 笔', '差异金额 ' + fmtMoney(k.diff_amount_cny)),
      card('good', '/recon', '对账一致率', fmtPct(k.match_rate), k.matched_orders + ' / ' + k.orders + ' 单无差异'),
      card('', '/data', '数据质量', k.rejected_rows + ' 拒收 · ' + k.dup_rows + ' 重复', '原始 ' + k.raw_rows + ' 行 → 清洗 ' + k.clean_rows + ' 行'),
    ].join('');
  }

  /* ---------------- 每日趋势（面积图 + 双12 标注 / 订单量柱状） ---------------- */
  function chartDaily(data, metric, promoDate) {
    if (!data || !data.length) return '<div class="empty">暂无数据</div>';
    const W = 660, H = 248, L = 56, R = 16, T = 18, B = 34;
    const pw = W - L - R, ph = H - T - B;
    const xs = (i) => (data.length === 1 ? L + pw / 2 : L + pw * i / (data.length - 1));
    const promoIdx = promoDate ? data.findIndex((d) => d.date === promoDate) : -1;
    let s = '';
    const xLabels = (ysBottom) => {
      const step = Math.max(1, Math.ceil(data.length / 7));
      let out = '';
      data.forEach((d, i) => {
        if (i % step === 0 || i === data.length - 1) {
          out += '<text x="' + xs(i).toFixed(1) + '" y="' + (ysBottom + 20) + '" text-anchor="middle" class="ax">' + d.date.slice(5) + '</text>';
        }
      });
      return out;
    };
    if (metric === 'orders') {
      const max = niceMax(Math.max.apply(null, data.map((d) => d.orders).concat([1])) * 1.16);
      const ys = (v) => T + ph - ph * v / max;
      for (let k = 0; k <= 4; k++) {
        const y = T + ph * k / 4, val = max * (1 - k / 4);
        s += '<line x1="' + L + '" y1="' + y + '" x2="' + (W - R) + '" y2="' + y + '" stroke="#eef2f7"/>';
        s += '<text x="' + (L - 8) + '" y="' + (y + 4) + '" text-anchor="end" class="ax">' + Math.round(val) + '</text>';
      }
      if (promoIdx >= 0) s += '<line x1="' + xs(promoIdx).toFixed(1) + '" y1="' + T + '" x2="' + xs(promoIdx).toFixed(1) + '" y2="' + (T + ph) + '" stroke="#f59e0b" stroke-width="1.2" stroke-dasharray="4 4"/><text x="' + (xs(promoIdx) + 6).toFixed(1) + '" y="' + (T + 10) + '" class="ax" style="fill:#b45309;font-weight:600">双12大促</text>';
      const bw = Math.min(20, pw / data.length * 0.56);
      data.forEach((d, i) => {
        const x = xs(i) - bw / 2, y = ys(d.orders), h = Math.max(1.5, T + ph - y);
        const tip = d.date + '\n订单量 ' + d.orders + ' 单\nGMV ' + fmtMoney(d.gmv) + '\n净结算 ' + fmtMoney(d.net_settlement);
        s += '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="3.5" fill="#6366f1" opacity="0.9" data-tip="' + esc(tip) + '"/>';
      });
      s += xLabels(T + ph);
      return '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img">' + s + '</svg>';
    }
    const max = niceMax(Math.max.apply(null, data.map((d) => Math.max(d.gmv, d.net_settlement))) * 1.06);
    const ys = (v) => T + ph - ph * v / max;
    s += '<defs><linearGradient id="gArea" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2563eb" stop-opacity="0.22"/><stop offset="1" stop-color="#2563eb" stop-opacity="0.015"/></linearGradient></defs>';
    for (let k = 0; k <= 4; k++) {
      const y = T + ph * k / 4, val = max * (1 - k / 4);
      s += '<line x1="' + L + '" y1="' + y + '" x2="' + (W - R) + '" y2="' + y + '" stroke="#eef2f7" stroke-width="1"/>';
      s += '<text x="' + (L - 8) + '" y="' + (y + 4) + '" text-anchor="end" class="ax">' + fmtWan(val) + '</text>';
    }
    if (promoIdx >= 0) {
      s += '<line x1="' + xs(promoIdx).toFixed(1) + '" y1="' + T + '" x2="' + xs(promoIdx).toFixed(1) + '" y2="' + (T + ph) + '" stroke="#f59e0b" stroke-width="1.2" stroke-dasharray="4 4"/>';
      s += '<text x="' + (xs(promoIdx) + 6).toFixed(1) + '" y="' + (T + 10) + '" class="ax" style="fill:#b45309;font-weight:600">双12大促</text>';
    }
    const gPts = data.map((d, i) => xs(i).toFixed(1) + ',' + ys(d.gmv).toFixed(1)).join(' ');
    const nPts = data.map((d, i) => xs(i).toFixed(1) + ',' + ys(d.net_settlement).toFixed(1)).join(' ');
    let area = 'M' + xs(0).toFixed(1) + ',' + (T + ph);
    data.forEach((d, i) => { area += ' L' + xs(i).toFixed(1) + ',' + ys(d.gmv).toFixed(1); });
    area += ' L' + xs(data.length - 1).toFixed(1) + ',' + (T + ph) + ' Z';
    s += '<path d="' + area + '" fill="url(#gArea)"/>';
    s += '<polyline points="' + nPts + '" fill="none" stroke="#0d9488" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" stroke-dasharray="1 0"/>';
    s += '<polyline points="' + gPts + '" fill="none" stroke="#2563eb" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>';
    data.forEach((d, i) => {
      const tip = d.date + '\nGMV  ' + fmtMoney(d.gmv) + '\n净结算 ' + fmtMoney(d.net_settlement) + '\n订单 ' + d.orders + ' 单';
      s += '<circle cx="' + xs(i).toFixed(1) + '" cy="' + ys(d.gmv).toFixed(1) + '" r="3" fill="#fff" stroke="#2563eb" stroke-width="2" data-tip="' + esc(tip) + '"/>';
      s += '<circle cx="' + xs(i).toFixed(1) + '" cy="' + ys(d.net_settlement).toFixed(1) + '" r="2.4" fill="#0d9488" data-tip="' + esc(tip) + '"/>';
    });
    s += xLabels(T + ph);
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img">' + s + '</svg>';
  }

  function chartTypes(items) {
    if (!items || !items.length) return '<div class="empty">暂无数据</div>';
    const rowH = 31, top = 8, W = 360;
    const H = top * 2 + items.length * rowH;
    const total = items.reduce((s, i) => s + i.amount_cny, 0) || 1;
    const maxAmt = Math.max.apply(null, items.map((i) => i.amount_cny).concat([1]));
    const bx = 122, bw = 118, tx = bx + bw + 8;
    let s = '';
    items.forEach((it, idx) => {
      const meta = A.DIFF_TYPE[it.diff_type] || { label: it.diff_type, color: '#64748b', desc: '' };
      const y = top + idx * rowH;
      const w = Math.max(4, bw * it.amount_cny / maxAmt);
      const tip = meta.label + '\n' + it.count + ' 笔 · ' + fmtMoney(it.amount_cny) + '（占差异金额 ' + fmtPct(it.amount_cny / total) + '）\n' + (meta.desc || '') + '\n点击 → 工作台按该类型筛选';
      s += '<g class="hit" data-tip="' + esc(tip) + '" onclick="location.href=\'/recon?type=' + it.diff_type + '\'">';
      s += '<rect x="0" y="' + y + '" width="' + W + '" height="' + rowH + '" fill="transparent"/>';
      s += '<text x="' + (bx - 8) + '" y="' + (y + 17) + '" text-anchor="end" class="axl">' + esc(meta.label) + '</text>';
      s += '<rect x="' + bx + '" y="' + (y + 6) + '" width="' + bw + '" height="14" rx="4" fill="#f1f5f9"/>';
      s += '<rect x="' + bx + '" y="' + (y + 6) + '" width="' + w.toFixed(1) + '" height="14" rx="4" fill="' + meta.color + '"/>';
      const amtTxt = it.amount_cny >= 10000 ? fmtWan(it.amount_cny) : '¥' + Math.round(it.amount_cny).toLocaleString('zh-CN');
      s += '<text x="' + tx + '" y="' + (y + 18) + '" class="ax">' + it.count + ' 笔 · ' + amtTxt + '</text>';
      s += '</g>';
    });
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img">' + s + '</svg>';
  }

  function renderCharts(ov) {
    $('#chartDaily').innerHTML = chartDaily(ov.daily, state.metric, ov.promo_date);
    $('#dailyLegend').innerHTML = state.metric === 'orders'
      ? '<span><i style="background:#6366f1"></i>每日订单量（去重后）</span>'
      : '<span><i style="background:#2563eb"></i>GMV</span><span><i style="background:#0d9488"></i>净结算</span><span class="hint">虚线 = 12-12 双 12 大促</span>';
    $('#chartTypes').innerHTML = chartTypes(ov.diff_types);
  }

  /* ---------------- 平台 / 店铺 / 重点差异 / 健康度 ---------------- */
  function renderPlatforms(ov) {
    $('#platList').innerHTML = ov.platforms.map((p) => {
      const color = A.PLATFORM_COLOR[p.platform] || '#64748b';
      return '<div class="plat-row" onclick="location.href=\'/recon?platform=' + p.platform + '\'">' +
        '<div class="plat-row-top"><span class="plat"><i style="background:' + color + '"></i></span><span class="name">' + esc(p.label) + '</span>' +
        '<span class="chip ' + (p.diff_count ? 'chip-red' : 'chip-ok') + '">差异 ' + p.diff_count + ' 笔</span>' +
        '<span class="amt">' + fmtMoney(p.gmv) + '</span></div>' +
        '<div class="plat-metrics">' +
          '<div>净结算<b>' + fmtMoney(p.net_settlement) + '</b></div>' +
          '<div>毛利<b>' + fmtMoney(p.gross_profit) + '</b></div>' +
          '<div>毛利率<b>' + fmtPct(p.gross_margin) + '</b></div>' +
          '<div>差异金额<b style="color:' + (p.diff_amount_cny > 0 ? 'var(--red)' : 'inherit') + '">' + fmtWan(p.diff_amount_cny) + '</b></div>' +
        '</div>' +
        '<div class="progress' + (p.match_rate < 0.8 ? ' warn' : '') + '" title="一致率 ' + fmtPct(p.match_rate) + '"><i style="width:' + Math.round(p.match_rate * 100) + '%"></i></div>' +
        '<div class="mini" style="margin-top:5px;display:flex;justify-content:space-between"><span>' + p.orders + ' 单</span><span>一致率 ' + fmtPct(p.match_rate) + '</span></div>' +
        '</div>';
    }).join('');
  }

  function renderStores(ov) {
    const max = Math.max.apply(null, ov.stores.map((s) => s.gmv).concat([1]));
    $('#storeList').innerHTML = ov.stores.map((s, i) =>
      '<div class="store-row" onclick="location.href=\'/recon?store=' + encodeURIComponent(s.store) + '\'">' +
        '<span class="store-rank">' + (i + 1) + '</span>' +
        '<div class="store-main"><div class="store-name"><span class="plat"><i style="background:' + (A.PLATFORM_COLOR[s.platform] || '#64748b') + '"></i></span>' + esc(s.label) +
          (s.diff_count ? '<span class="chip chip-red">差 ' + s.diff_count + '</span>' : '') + '</div>' +
          '<div class="store-bar"><i style="width:' + Math.round(s.gmv / max * 100) + '%"></i></div></div>' +
        '<div class="store-val">' + fmtWan(s.gmv) + '<div class="mini" style="text-align:right">' + s.orders + ' 单</div></div>' +
      '</div>').join('');
  }

  function renderTopDiffs() {
    const top = state.diffs.slice().sort((a, b) => b.diff_amount_cny - a.diff_amount_cny).slice(0, 4);
    $('#topDiffs').innerHTML = top.map((d) => {
      const dt = A.DIFF_TYPE[d.diff_type] || { label: d.diff_type, color: '#64748b' };
      return '<a class="topdiff" href="/orders/' + esc(d.order_no) + '">' +
        '<div class="td-main"><div class="td-title"><span class="mono">' + esc(d.order_no) + '</span>' +
        '<span class="chip" style="background:' + dt.color + '1a;color:' + dt.color + '">' + esc(dt.label) + '</span>' +
        '<span class="chip chip-gray">' + esc(A.PLATFORM[d.platform] || d.platform) + '</span></div>' +
        '<div class="td-sub">' + esc(d.ai_root_cause || d.detail || '') + '</div></div>' +
        '<div class="td-amt">+' + fmtMoney(d.diff_amount_cny) + '</div><div class="td-arrow">›</div></a>';
    }).join('') || '<div class="empty">暂无差异</div>';
  }

  function renderHealth(ov) {
    const k = ov.kpi, ai = ov.ai;
    const r = 50, c = 2 * Math.PI * r;
    const rate = Math.max(0, Math.min(1, k.match_rate || 0));
    const ring = '<div style="position:relative;width:124px;height:124px;flex:none"><svg width="124" height="124" viewBox="0 0 124 124">' +
      '<circle cx="62" cy="62" r="' + r + '" fill="none" stroke="#eef2f7" stroke-width="11"/>' +
      '<circle cx="62" cy="62" r="' + r + '" fill="none" stroke="url(#ringGrad)" stroke-width="11" stroke-linecap="round" stroke-dasharray="' + c.toFixed(1) + '" stroke-dashoffset="' + (c * (1 - rate)).toFixed(1) + '" transform="rotate(-90 62 62)"/>' +
      '<defs><linearGradient id="ringGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#34d399"/><stop offset="1" stop-color="#0d9488"/></linearGradient></defs></svg>' +
      '<div style="position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center"><div style="font-size:23px;font-weight:700;letter-spacing:-.5px">' + fmtPct(k.match_rate) + '</div><div class="mini">对账一致率</div></div></div>';
    const rows = [
      ['#059669', '无差异订单', k.matched_orders + ' 单 / ' + k.orders + ' 单'],
      ['#dc2626', '差异订单', k.diff_count + ' 笔 · ' + fmtMoney(k.diff_amount_cny)],
      ['#d97706', '需人工复核', k.need_human + ' 笔'],
      ['#2563eb', '已确认 / 已忽略', k.review_confirmed + ' / ' + k.review_ignored],
      ['#7c3aed', 'AI 归因引擎', ai.mode === 'llm' ? (ai.model + ' · ' + ai.latency_ms + ' ms') : '规则引擎兜底'],
    ].map((x) => '<div class="health-row"><span class="hl"><i style="background:' + x[0] + '"></i>' + x[1] + '</span><span class="hv">' + x[2] + '</span></div>').join('');
    $('#healthPanel').innerHTML = '<div style="display:flex;gap:20px;align-items:center;flex-wrap:wrap">' + ring + '<div style="flex:1;min-width:220px">' + rows + '</div></div>';
  }

  /* ---------------- AI 对账简报（流式） ---------------- */
  const BRIEF_PROMPT = '请写一段「本期对账简报」，可以直接发到财务群里。要求：120 字以内；包含 GMV、净结算、毛利率、对账一致率、差异笔数与金额、最值得关注的一笔差异（写订单号），以及今天的第一动作。用短段落，不要分点。';

  function renderBrief(text, streaming) {
    $('#briefBody').innerHTML = A.mdLite(text) + (streaming ? '<span class="typing"></span>' : '');
  }

  async function generateBrief(force) {
    if (state.briefing) return;
    const seq = state.ov ? state.ov.latest_run.seq : 0;
    if (!force) {
      try {
        const cached = JSON.parse(sessionStorage.getItem(BRIEF_KEY) || 'null');
        if (cached && cached.seq === seq && cached.text) {
          renderBrief(cached.text, false);
          $('#briefHint').textContent = '已生成 · 本期 run #' + seq;
          $('#briefMeta').textContent = '来源：' + (cached.mode === 'llm' ? 'DeepSeek 大模型' : '规则应答（未配置 Key）');
          return;
        }
      } catch (e) { /* ignore */ }
    }
    state.briefing = true;
    $('#btnBrief').disabled = true;
    $('#briefHint').textContent = 'AI 正在生成…';
    $('#briefMeta').textContent = '正在读取本期订单与差异…';
    renderBrief('', true);
    let text = '';
    try {
      const info = await A.streamChat([{ role: 'user', content: BRIEF_PROMPT }], (d) => { text += d; renderBrief(text, true); });
      renderBrief(text, false);
      sessionStorage.setItem(BRIEF_KEY, JSON.stringify({ seq, text, mode: info.mode }));
      $('#briefHint').textContent = '已生成 · 本期 run #' + seq;
      $('#briefMeta').textContent = '来源：' + (info.mode === 'llm' ? 'DeepSeek 大模型流式生成' : '规则应答（未配置 Key）');
    } catch (e) {
      renderBrief('生成失败：' + e.message, false);
      $('#briefHint').textContent = '生成失败';
    }
    state.briefing = false;
    $('#btnBrief').disabled = false;
  }

  function loadBrief(ov) {
    const seq = ov.latest_run.seq;
    try {
      const cached = JSON.parse(sessionStorage.getItem(BRIEF_KEY) || 'null');
      if (cached && cached.seq === seq && cached.text) {
        renderBrief(cached.text, false);
        $('#briefHint').textContent = '已生成 · 本期 run #' + seq;
        $('#briefMeta').textContent = '来源：' + (cached.mode === 'llm' ? 'DeepSeek 大模型' : '规则应答（未配置 Key）');
        return;
      }
    } catch (e) { /* ignore */ }
    setTimeout(() => generateBrief(true), 220);
  }

  /* ---------------- 事件 ---------------- */
  $$('#dailySeg .seg-btn').forEach((btn) => btn.addEventListener('click', () => {
    state.metric = btn.dataset.metric;
    $$('#dailySeg .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    if (state.ov) renderCharts(state.ov);
  }));
  $('#btnBrief').addEventListener('click', () => generateBrief(true));

  load();
})();
