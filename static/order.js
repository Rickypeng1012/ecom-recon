/* 订单 360° 详情页：金额对账 / AI 归因 + 深度解读（流式） / 全链路追踪 / 人工确认 */
(function () {
  'use strict';
  const A = window.App;
  const { $, esc, fmtMoney, fmtAmt, fmt2 } = A;

  A.mountNav('recon');
  A.onRefresh(load);

  const orderNo = decodeURIComponent(location.pathname.split('/').pop() || '').toUpperCase();
  const state = { data: null, ov: null, whyBusy: false };

  /* ---------------- 加载 ---------------- */
  async function load() {
    const res = await Promise.all([A.api('/api/overview'), A.api('/api/order/' + encodeURIComponent(orderNo))]);
    const ov = res[0], data = res[1];
    if (ov && !ov.empty) { state.ov = ov; A.fillTopbar(ov); }
    state.data = data;
    A.guard($('#btnRerunAi'), 'ai_run');
    render();
  }

  function render() {
    const data = state.data;
    if (!data) return;
    const d = data.diff;
    const dt = A.DIFF_TYPE[d.diff_type] || { label: data.diff_type_label, color: '#64748b' };
    const rev = A.REVIEW[d.review_status || 'open'] || A.REVIEW.open;

    $('#crumbOrder').textContent = data.order_no;
    document.title = data.order_no + ' · 订单详情 · 星城影像 Ecom Recon';
    $('#orderNo').textContent = data.order_no;
    $('#orderSub').innerHTML =
      '<span class="plat"><i style="background:' + (A.PLATFORM_COLOR[d.platform] || '#64748b') + '"></i>' + esc(data.platform_label) + '</span>' +
      '<span class="chip chip-gray">' + esc(data.store_label || '—') + '</span>' +
      '<span class="chip" style="background:' + dt.color + '1a;color:' + dt.color + '">' + esc(data.diff_type_label) + '</span>' +
      '<span class="chip ' + rev.cls + '">' + rev.label + '</span>' +
      '<span class="chip chip-gray">差异 ' + esc(d.currency) + ' ' + fmt2(d.diff_amount) + '</span>';
    renderAmount(data);
    renderTrace(data);
    renderAi(data);
    renderReview(data);
    renderEvents(data);
  }

  /* ---------------- 操作记录（审计时间线） ---------------- */
  function renderEvents(data) {
    const events = data.events || [];
    if (!events.length) { $('#eventList').innerHTML = '<div class="empty">尚无人工操作 · 确认 / 忽略 / 重置后会在这里留下审计记录</div>'; return; }
    $('#eventList').innerHTML = events.map((e) => {
      const trans = (e.from_state || e.to_state)
        ? ((A.REVIEW[e.from_state] || {}).label || e.from_state || '—') + ' → ' + ((A.REVIEW[e.to_state] || {}).label || e.to_state || '—')
        : '';
      const detail = [e.detail || '', trans].filter(Boolean).join(' · ');
      return '<div class="ev-row"><span class="ev-dot"></span><div class="ev-main">' +
        '<div class="ev-top"><b>' + esc(A.AUDIT_ACTION[e.action] || e.action) + '</b>' +
        '<span class="chip chip-gray">' + esc(e.action) + '</span>' +
        '<span class="ev-time">' + esc(e.ts) + '</span></div>' +
        '<div class="ev-detail">' + esc(e.actor || e.role || '') + (detail ? ' · ' + esc(detail) : '') + '</div>' +
      '</div></div>';
    }).join('');
  }

  /* ---------------- 金额对账 ---------------- */
  function renderAmount(data) {
    const d = data.diff, erp = data.erp, banks = data.banks || [];
    const box = (label, val, sub, miss) => '<div class="amt-box' + (miss ? ' miss' : '') + '"><div class="al">' + label + '</div><div class="av">' + (miss ? '无记录' : val) + '</div><div class="as">' + sub + '</div></div>';
    $('#amtBody').innerHTML =
      '<div class="amt-grid">' +
        box('平台净结算', fmtAmt(d.statement_amount, d.currency), '去重后账单净额', d.statement_amount == null) +
        box('ERP 销售额', fmtAmt(d.erp_amount, d.currency), erp ? '状态 ' + esc(erp.order_status) + (erp.order_status === 'REFUNDED' ? '（已退款）' : '') : 'ERP 查无此单', d.erp_amount == null) +
        box('银行回款', fmtAmt(d.received_amount, d.currency), banks.length ? esc(banks[0].channel) : '无回款流水', d.received_amount == null) +
      '</div>' +
      '<div class="diff-banner"><span class="db-l">' + esc(data.diff_type_label) + '</span><span class="db-v">+' + fmtMoney(d.diff_amount_cny) + '</span>' +
      '<span class="db-s">' + esc(d.detail || '') + (d.currency === 'USD' ? '（原币 +$' + fmt2(d.diff_amount) + ' × 7.10 汇率）' : '') + '</span></div>';
  }

  /* ---------------- 全链路追踪 ---------------- */
  function rawBox(r) {
    const cells = [
      ['order_no', r.order_no, A.isDirtyOrder(r.order_no)],
      ['store', r.store, false],
      ['statement_date', r.statement_date, false],
      ['sku', r.sku, false],
      ['qty', r.qty, String(r.qty == null ? '' : r.qty).trim() === '0'],
      ['gross_amount', r.gross_amount, A.hasSymbol(r.gross_amount)],
      ['commission', r.commission, A.hasSymbol(r.commission)],
      ['promo_fee', r.promo_fee, A.hasSymbol(r.promo_fee)],
      ['refund_amount', r.refund_amount, A.hasSymbol(r.refund_amount)],
      ['currency', r.currency, !['CNY', 'USD'].includes(String(r.currency || '').trim())],
    ];
    const parts = cells.map((c) => {
      let s = String(c[1] == null ? '' : c[1]);
      if (c[2] && s !== s.trim()) s = A.visibleSpace(s);
      return '<span class="k">' + c[0] + '</span> <span class="v' + (c[2] ? ' dirty' : '') + '">' + esc(s) + '</span>';
    });
    let lines = '';
    for (let i = 0; i < parts.length; i += 2) lines += '<div>' + parts[i] + (parts[i + 1] ? '   ' + parts[i + 1] : '') + '</div>';
    return '<div class="k" style="margin-bottom:3px"># 文件行 ' + r.row_no + ' · ' + esc(r.source_file || '') + '</div>' + lines;
  }

  function renderTrace(data) {
    const raw = data.raw || [], clean = data.clean || [], erp = data.erp, banks = data.banks || [];
    const cleanTbl = clean.length
      ? '<table class="mini-tbl"><thead><tr><th>rn</th><th>订单号</th><th>日期</th><th>数量</th><th>成交</th><th>佣金</th><th>推广</th><th>退款</th><th>净结算</th><th>币种</th></tr></thead><tbody>' +
        clean.map((c) => '<tr><td>' + c.dup_rank + (c.dup_rank > 1 ? ' <span class="chip chip-warn">重复行</span>' : '') + '</td><td class="mono">' + esc(c.order_no) + '</td><td>' + esc(c.statement_date) + '</td><td class="num">' + c.qty + '</td>' +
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
      : '<div class="rawbox">银行流水中无对应回款（MISSING_PAYOUT）</div>';

    const d = data.diff;
    const dt = A.DIFF_TYPE[d.diff_type] || { label: data.diff_type_label, color: '#64748b' };

    $('#traceBody').innerHTML =
      '<div class="tstep"><div class="tdot">1</div><div class="tbody">' +
        '<div class="ttitle">ODS 原始行 <span class="tag">raw_statement</span><span class="tag">' + raw.length + ' 行</span><span class="tag">' + (raw.length ? '原样落地，未改一个字符' : '平台账单无记录') + '</span></div>' +
        (raw.length
          ? raw.map((r) => '<div class="rawbox" style="margin-top:8px">' + rawBox(r) + '</div>').join('')
          : '<div class="rawbox" style="margin-top:8px">空 · 该订单在平台账单中不存在（ERP_ONLY 场景）</div>') +
      '</div></div>' +
      '<div class="tstep"><div class="tdot">2</div><div class="tbody">' +
        '<div class="ttitle">DWD 清洗后 <span class="tag">clean_statements</span><span class="tag">' + clean.length + ' 行</span>' + (clean.some((c) => c.dup_rank > 1) ? '<span class="chip chip-warn">rn=2 重复行 → is_duplicate=1</span>' : '') + '</div>' +
        '<div style="margin-top:8px;overflow:auto">' + cleanTbl + '</div>' +
      '</div></div>' +
      '<div class="tstep"><div class="tdot">3</div><div class="tbody">' +
        '<div class="ttitle">ERP 订单 &amp; 银行回款 <span class="tag">erp_orders / bank_settlements</span></div>' +
        '<div style="margin-top:8px">' + erpBlock + bankBlock + '</div>' +
      '</div></div>' +
      '<div class="tstep"><div class="tdot">4</div><div class="tbody">' +
        '<div class="ttitle">ADS 对账结论 <span class="tag">recon_diffs</span><span class="chip" style="background:' + dt.color + '1a;color:' + dt.color + '">' + esc(data.diff_type_label) + '</span></div>' +
        '<div class="kv" style="margin-top:8px"><div class="full"><dt>判定依据</dt><dd>' + esc(d.detail || '') + '</dd></div>' +
        '<div><dt>差异金额</dt><dd>' + esc(d.currency) + ' ' + fmt2(d.diff_amount) + '</dd></div>' +
        '<div><dt>折算 CNY</dt><dd><b>' + fmtMoney(d.diff_amount_cny) + '</b></dd></div></div>' +
      '</div></div>';
  }

  /* ---------------- AI 归因 + 深度解读 ---------------- */
  function renderAi(data) {
    const d = data.diff;
    const cat = A.CATEGORY[d.ai_category] || { label: d.ai_category || '—', color: '#64748b' };
    const ai = (state.ov && state.ov.ai) || {};
    const modelName = ai.mode === 'llm' ? ai.model : (ai.model_configured || 'deepseek-chat');
    const note = d.ai_mode === 'llm'
      ? '模型 ' + esc(modelName) + ' · 输出经 Pydantic 校验（6 类枚举 / 置信度 0~1 / 长度约束）'
      : '规则表兜底' + (ai.available ? ' · 点右上「重跑 AI 归因」可升级大模型' : ' · 未配置 LLM_API_KEY');
    $('#aiHint').innerHTML = d.ai_mode === 'llm' ? '大模型归因' : '规则引擎兜底' + (A.state.aiBusy ? ' · 正在调用大模型…' : '');

    $('#aiBody').innerHTML =
      '<div class="ai-card" style="border:none;padding:0;background:transparent">' +
        '<div class="ai-top">' +
          '<span class="chip" style="background:' + cat.color + '1a;color:' + cat.color + '">' + esc(cat.label) + '</span>' +
          '<span class="chip ' + (d.ai_mode === 'llm' ? 'chip-purple' : 'chip-warn') + '">' + (d.ai_mode === 'llm' ? '大模型 · ' + esc(modelName) : '规则引擎兜底') + '</span>' +
          (d.ai_need_human ? '<span class="chip chip-red">需人工复核</span>' : '<span class="chip chip-gray">可自动处理</span>') +
          '<span class="conf-wrap">置信度 <span class="conf-bar"><span class="conf-fill" style="width:' + Math.round((d.ai_confidence || 0) * 100) + '%"></span></span><b>' + (d.ai_confidence == null ? '—' : Math.round(d.ai_confidence * 100) + '%') + '</b></span>' +
        '</div>' +
        '<div class="ai-text"><b>根因：</b>' + esc(d.ai_root_cause || '—') + '</div>' +
        '<div class="ai-text"><b>建议动作：</b>' + esc(d.ai_action || '—') + '</div>' +
        '<div class="mini" style="margin-top:9px">' + note + '</div>' +
        '<div class="why-box">' +
          '<div class="why-title">✦ AI 深度解读 <span class="hint" style="font-weight:400;color:#94a3b8">把金额、链路、风险一次讲透</span></div>' +
          '<div class="why-text" id="whyText">点下方按钮，AI 会结合这笔订单的金额对比、原始账单、ERP 与回款记录，说明最可能的原因、风险敞口与下一步动作。</div>' +
          '<button class="btn btn-grad btn-sm" id="btnWhy" style="margin-top:10px">✦ 生成深度解读</button>' +
        '</div>' +
      '</div>';
  }

  async function deepExplain() {
    if (state.whyBusy || !state.data) return;
    state.whyBusy = true;
    const btn = $('#btnWhy'), box = $('#whyText');
    A.setBtn(btn, true, '生成中…');
    box.innerHTML = '<span class="typing"></span>';
    let text = '';
    const prompt = '请深度解读 ' + state.data.order_no + ' 这笔差异。要求：150 字以内，3 句话：第一句讲清差异怎么来的（引用金额/币种），第二句讲风险或影响，第三句给下一步动作；提到订单号请写原始订单号。';
    try {
      const info = await A.streamChat([{ role: 'user', content: prompt }], (d) => { text += d; box.innerHTML = A.mdLite(text) + '<span class="typing"></span>'; });
      box.innerHTML = A.mdLite(text);
      const meta = document.createElement('div');
      meta.className = 'mini';
      meta.style.marginTop = '8px';
      meta.textContent = info.mode === 'llm' ? '由 ' + (info.model || '大模型') + ' 结合本期数据流式生成' : '规则应答（未配置大模型 Key）';
      box.appendChild(meta);
    } catch (e) {
      box.textContent = '生成失败：' + e.message;
    }
    state.whyBusy = false;
    A.setBtn(btn, false);
  }

  /* ---------------- 人工确认 ---------------- */
  function renderReview(data) {
    const d = data.diff;
    const rev = A.REVIEW[d.review_status || 'open'] || A.REVIEW.open;
    const btns = [
      ['confirmed', '✓ 确认差异', 'rev-confirmed', 'review_confirm'],
      ['processing', '◐ 标记处理中', 'rev-processing', 'review_processing'],
      ['ignored', '○ 忽略', 'rev-ignored', 'review_ignore'],
      ['open', '↺ 重置待处理', 'rev-open', 'review_reset'],
    ].map((x) => '<button class="rev-btn ' + x[2] + (rev.label === A.REVIEW[x[0]].label ? ' active' : '') + '" data-status="' + x[0] + '" data-perm="' + x[3] + '">' + x[1] + '</button>').join('');
    $('#revActions').innerHTML = btns;
    A.$$('#revActions .rev-btn').forEach((b) => A.guard(b, b.dataset.perm));
    const ro = !A.can('review_confirm') && !A.can('review_processing');
    $('#revNote').innerHTML = (ro ? '<b>当前身份只读</b>：可查看全部证据链与 AI 建议，但不能修改处理状态 · ' : '') +
      (d.reviewed_at ? '最近更新：' + d.reviewed_at + '（' + rev.label + '）' : '尚未人工处理 · 默认「待处理」') +
      ' · 状态写入 recon_diffs.review_status 并记入审计；重新抽取 ETL 会重建差异快照（回到待处理）。';
  }

  async function setReview(status) {
    try {
      await A.api('/api/diffs/' + encodeURIComponent(orderNo) + '/review', { method: 'POST', body: JSON.stringify({ status }) });
      A.toast(orderNo + ' 已标记为「' + A.REVIEW[status].label + '」', 'ok', 2200);
      await load();
    } catch (e) { A.toast('更新失败：' + e.message, 'err'); }
  }

  /* ---------------- 事件 ---------------- */
  $('#revActions').addEventListener('click', (e) => {
    const b = e.target.closest('.rev-btn');
    if (b) setReview(b.dataset.status);
  });
  $('#aiBody').addEventListener('click', (e) => { if (e.target.closest('#btnWhy')) deepExplain(); });
  $('#btnRerunAi').addEventListener('click', async () => { await A.runAi({ silent: false }); });

  load();
})();
