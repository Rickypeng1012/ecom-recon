/* 数据管道页：流水线 / 数据浏览（原始·清洗·拒收）/ 运行历史 / SQL 现场执行 / n8n 控制台 */
(function () {
  'use strict';
  const A = window.App;
  const { $, $$, esc, fmt2 } = A;

  A.mountNav('data');
  A.onRefresh(load);

  const state = { ov: null, explorer: null, runs: [], sql: [], exp: { tab: 'raw', platform: '', q: '' }, sqlRun: {}, logs: [], up: { file: null, busy: false } };
  const STAGE_NAMES = ['抽取 ODS', '清洗 · 去重', '加载维表', '三方对账', '差异归因'];
  const STAGE_UNITS = ['行', '行', '行', '笔差异', '条'];
  const EXP_PLATS = [['', '全部'], ['tmall', '天猫'], ['douyin', '抖音'], ['amazon', '亚马逊']];

  async function load() {
    const res = await Promise.all([A.api('/api/overview'), A.api('/api/runs'), A.api('/api/explorer'), A.api('/api/sql')]);
    const ov = res[0];
    if (!ov || ov.empty) return;
    state.ov = ov;
    state.runs = res[1].items || [];
    state.explorer = res[2];
    state.sql = res[3].items || [];
    A.fillTopbar(ov);
    renderPipeline(ov);
    renderExplorer();
    renderRuns();
    renderRunSteps(ov);
    renderSqlPanel();
    applyGuards();
    A.autoUpgradeAi(ov);
  }

  function applyGuards() {
    A.guard($('#btnRerunAi'), 'ai_run');
    A.guard($('#btnHook'), 'etl_run');
    A.guard($('#btnUpload'), 'upload');
    A.guard($('#btnReset'), 'upload');
    const r = A.roleInfo();
    const hint = $('#uploadRoleHint');
    if (hint) hint.textContent = A.can('upload')
      ? '当前身份：' + r.label + ' · ' + r.person + '（可导入账单）'
      : '当前身份：' + r.label + ' · 仅财务主管可导入账单';
    const reset = $('#btnReset');
    if (reset) reset.style.display = (state.explorer && state.explorer.has_backup) ? '' : 'none';
  }

  /* ---------------- 导入平台账单 / 恢复演示数据 ---------------- */
  async function doUpload() {
    if (state.up.busy) return;
    const f = state.up.file;
    if (!f) { A.toast('请先选择一个 CSV 文件（可点「下载示例账单」拿一份来演示）', 'warn', 3200); return; }
    const platform = $('#upPlatform').value;
    state.up.busy = true;
    const btn = $('#btnUpload');
    A.setBtn(btn, true, '上传并重算…');
    $('#upResult').innerHTML = '<span class="hint">正在上传账单并重跑对账…</span>';
    try {
      const fd = new FormData();
      fd.append('platform', platform);
      fd.append('file', f, f.name);
      const res = await fetch('/api/upload/statement', { method: 'POST', body: fd, headers: { 'X-Role': A.state.role } });
      let js = null;
      try { js = await res.json(); } catch (e) { js = null; }
      if (!res.ok) throw new Error((js && js.detail) || ('HTTP ' + res.status));
      const info = js.import, run = js.run;
      const mapped = Object.keys(info.mapped).map((k) => k + '←' + info.mapped[k]).join(' · ');
      $('#upResult').innerHTML =
        '<div class="up-line"><span class="chip chip-ok">导入成功</span><b>' + esc(info.platform_label) + '账单</b> · ' + esc(info.file) + ' · <b>' + info.rows + '</b> 行（追加批次）· 已自动重算</div>' +
        '<div class="up-line">run #' + run.seq + '：原始 ' + run.raw_rows + ' → 清洗 ' + run.clean_rows + '（拒收 ' + run.rejected_rows + ' · 重复 ' + run.dup_rows + '）→ 差异 <b>' + run.diff_count + '</b> 笔 / ' + A.fmtMoney(run.diff_amount_cny) + '</div>' +
        '<div class="up-line hint">列映射：' + esc(mapped) + '</div>';
      A.toast('已导入 ' + info.platform_label + '账单 ' + info.rows + ' 行 → 重算差异 ' + run.diff_count + ' 笔', 'ok', 3600);
      state.up.file = null;
      $('#upFile').value = '';
      $('#upFileName').textContent = '选择 CSV 文件…';
      await load();
      if (A.state.overview && A.state.overview.ai && A.state.overview.ai.available) await A.runAi({ silent: false });
    } catch (e) {
      $('#upResult').innerHTML = '<div class="up-line"><span class="chip chip-red">导入失败</span>' + esc(e.message) + '</div>';
      A.toast('导入失败：' + e.message, 'err', 5000);
    }
    state.up.busy = false;
    A.setBtn(btn, false);
    applyGuards();
  }

  async function doReset() {
    if (state.up.busy) return;
    state.up.busy = true;
    const btn = $('#btnReset');
    A.setBtn(btn, true, '恢复中…');
    try {
      const res = await A.api('/api/upload/reset', { method: 'POST' });
      A.toast('已恢复演示数据 → 原始 ' + res.run.raw_rows + ' 行 · 差异 ' + res.run.diff_count + ' 笔', 'ok', 3200);
      $('#upResult').innerHTML = '<div class="up-line"><span class="chip chip-ok">已恢复演示数据</span>run #' + res.run.seq + '：原始 ' + res.run.raw_rows + ' 行 → 清洗 ' + res.run.clean_rows + ' → 差异 ' + res.run.diff_count + ' 笔</div>';
      await load();
      if (A.state.overview && A.state.overview.ai && A.state.overview.ai.available) await A.runAi({ silent: false });
    } catch (e) { A.toast('恢复失败：' + e.message, 'err', 5000); }
    state.up.busy = false;
    A.setBtn(btn, false);
    applyGuards();
  }

  /* ---------------- 流水线 ---------------- */
  function renderPipeline(ov) {
    const r = ov.latest_run, steps = r.steps || [];
    $('#pipeline').innerHTML = STAGE_NAMES.map((name, i) => {
      const st = steps[i] || { rows: 0, duration_ms: 0 };
      return '<div class="stage"><div class="stage-top"><span class="stage-idx">' + (i + 1) + '</span>' + name + '</div>' +
        '<div class="stage-rows">' + st.rows + '<small>' + STAGE_UNITS[i] + '</small></div>' +
        '<div class="stage-meta">' + st.duration_ms + ' ms' + (st.extra ? ' · ' + esc(st.extra) : '') + '</div></div>';
    }).join('');
    $('#pipelineMeta').textContent = 'run #' + r.seq + ' · ' + (A.TRIGGER[r.trigger] || r.trigger) + ' · 总耗时 ' + r.duration_ms + ' ms · ' + (r.started_at || '');
  }

  /* ---------------- 数据浏览 ---------------- */
  function renderExplorer() {
    const ex = state.explorer;
    if (!ex) return;
    $('#cntRaw').textContent = ex.counts.raw;
    $('#cntClean').textContent = ex.counts.clean;
    $('#cntRej').textContent = ex.counts.rejects;
    $$('#explorerSeg .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.exp.tab));
    $('#expPills').innerHTML = EXP_PLATS.map((x) =>
      '<button class="pill' + (state.exp.platform === x[0] ? ' active' : '') + '" data-platform="' + x[0] + '">' + x[1] + '</button>').join('');

    const q = (state.exp.q || '').toLowerCase();
    const hit = (o) => !q || JSON.stringify(Object.values(o)).toLowerCase().includes(q);
    let html = '', legend = '';

    if (state.exp.tab === 'raw') {
      const rows = ex.raw.filter((r) => (!state.exp.platform || r.platform === state.exp.platform) && hit(r));
      html = '<table class="exp"><thead><tr><th>平台</th><th class="num">行号</th><th>订单号（原始）</th><th>店铺（原始）</th><th>结算日期（原始）</th><th>SKU</th><th class="num">数量</th><th class="num">成交金额</th><th class="num">佣金</th><th class="num">推广费</th><th class="num">退款</th><th>币种（原始）</th></tr></thead><tbody>' +
        rows.map((r) => '<tr>' +
          '<td><span class="plat"><i style="background:' + (A.PLATFORM_COLOR[r.platform] || '#64748b') + '"></i>' + (A.PLATFORM[r.platform] || r.platform) + '</span></td>' +
          '<td class="num">' + r.row_no + '</td>' +
          A.rawCell(r.order_no, A.isDirtyOrder(r.order_no)) +
          '<td class="mono">' + esc(r.store || '') + '</td>' +
          '<td class="mono">' + esc(r.statement_date) + '</td>' +
          '<td class="mono">' + esc(r.sku) + '</td>' +
          A.rawCell(r.qty, String(r.qty == null ? '' : r.qty).trim() === '0') +
          A.rawCell(r.gross_amount, A.hasSymbol(r.gross_amount)) +
          A.rawCell(r.commission, A.hasSymbol(r.commission)) +
          A.rawCell(r.promo_fee, A.hasSymbol(r.promo_fee)) +
          A.rawCell(r.refund_amount, A.hasSymbol(r.refund_amount)) +
          A.rawCell(r.currency, !['CNY', 'USD'].includes(String(r.currency || '').trim())) +
          '</tr>').join('') + '</tbody></table>';
      legend = '<span><i style="background:#fff7ed;border:1px solid #fdba74"></i>橙色 = 被清洗规则识别的「脏格式」：¥ / $ 符号、千分位、订单号大小写与首尾空格、币种别名（RMB / usd）、qty=0</span>' +
        '<span>当前 ' + rows.length + ' 行（原始 87 行 = 82 单去重后 + 3 行重复 + 2 行将拒收）</span>';
    } else if (state.exp.tab === 'clean') {
      const rows = ex.clean.filter((r) => (!state.exp.platform || r.platform === state.exp.platform) && hit(r));
      html = '<table class="exp"><thead><tr><th>平台</th><th>店铺（已归一）</th><th class="num">行号</th><th>订单号</th><th>结算日期</th><th>SKU</th><th class="num">数量</th><th class="num">成交</th><th class="num">佣金</th><th class="num">推广费</th><th class="num">退款</th><th class="num">净结算</th><th>币种</th><th class="num">rn</th></tr></thead><tbody>' +
        rows.map((r) => '<tr' + (r.dup_rank > 1 ? ' class="dup-row"' : '') + '>' +
          '<td><span class="plat"><i style="background:' + (A.PLATFORM_COLOR[r.platform] || '#64748b') + '"></i>' + (A.PLATFORM[r.platform] || r.platform) + '</span></td>' +
          '<td>' + esc((state.ov && state.ov.stores.find((s) => s.store === r.store) || {}).label || r.store || '') + '</td>' +
          '<td class="num">' + r.row_no + '</td><td class="mono">' + esc(r.order_no) + '</td><td class="mono">' + esc(r.statement_date) + '</td><td class="mono">' + esc(r.sku) + '</td>' +
          '<td class="num">' + r.qty + '</td><td class="num">' + fmt2(r.gross_amount) + '</td><td class="num">' + fmt2(r.commission) + '</td><td class="num">' + fmt2(r.promo_fee) + '</td>' +
          '<td class="num">' + fmt2(r.refund_amount) + '</td><td class="num"><b>' + fmt2(r.net_settlement) + '</b></td><td>' + esc(r.currency) + '</td><td class="num">' + r.dup_rank + '</td>' +
          '</tr>').join('') + '</tbody></table>';
      legend = '<span><i style="background:#fffbeb;border:1px solid #f59e0b"></i>黄色行 = 重复结算行（rn&gt;1 → is_duplicate=1）</span><span>当前 ' + rows.length + ' 行（85 行 = 82 单去重后 + 3 行重复）· 金额已为纯数字、币种已归一为 CNY / USD、店铺名已归一为店铺码</span>';
    } else {
      const rows = ex.rejects.filter((r) => hit(r));
      html = '<table class="exp"><thead><tr><th>来源文件</th><th class="num">行号</th><th>拒收原因</th><th>原始行（raw_json）</th></tr></thead><tbody>' +
        rows.map((r) => '<tr><td class="mono">' + esc(r.source_file) + '</td><td class="num">' + r.row_no + '</td><td class="rej-reason">' + esc(r.reason) + '</td><td class="mono" style="white-space:normal;max-width:420px;word-break:break-all;color:#64748b;font-size:11px">' + esc(r.raw_json) + '</td></tr>').join('') +
        '</tbody></table>';
      legend = '<span><i style="background:#fee2e2;border:1px solid #fca5a5"></i>校验失败的行不进入 DWD，落入 raw_rejects 并保留原始行，便于回溯</span>';
    }
    $('#explorerWrap').innerHTML = html || '<div class="empty">没有匹配的行</div>';
    $('#explorerLegend').innerHTML = legend;
  }

  /* ---------------- 运行历史 / 日志 ---------------- */
  function renderRuns() {
    const rows = state.runs.slice(0, 6).map((r) =>
      '<tr><td class="num">#' + r.seq + '</td><td>' + (A.TRIGGER[r.trigger] || esc(r.trigger)) + '</td>' +
      '<td class="mono">' + esc((r.started_at || '').slice(11)) + '</td><td class="num">' + r.duration_ms + ' ms</td>' +
      '<td class="num">' + r.raw_rows + ' → ' + r.clean_rows + '</td><td class="num">' + r.diff_count + ' 笔</td>' +
      '<td>' + (r.status === 'success' ? '<span class="chip chip-ok">成功</span>' : '<span class="chip chip-red">' + esc(r.status) + '</span>') + '</td></tr>')
      .join('');
    $('#runHistory').innerHTML = '<table class="mini-table"><thead><tr><th class="num">#</th><th>触发</th><th>开始</th><th class="num">耗时</th><th class="num">原始 → 清洗</th><th class="num">差异</th><th>状态</th></tr></thead><tbody>' + rows + '</tbody></table>';
  }

  function renderRunSteps(ov) {
    const r = ov.latest_run, steps = r.steps || [];
    $('#runStepsMeta').textContent = '#' + r.seq + ' · ' + (A.TRIGGER[r.trigger] || r.trigger) + ' · ' + r.duration_ms + ' ms';
    $('#runSteps').innerHTML = steps.map((st, i) =>
      '<div class="step"><div class="step-dot">' + (i + 1) + '</div><div class="step-body">' +
      '<div class="step-title">' + esc(st.label) + '</div>' +
      '<div class="step-meta">' + esc(st.step) + ' · ' + st.rows + ' 行' + (st.extra ? ' · ' + esc(st.extra) : '') + '</div></div>' +
      '<div class="step-time">' + st.duration_ms + ' ms</div></div>').join('');
  }

  /* ---------------- SQL 现场执行 ---------------- */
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
    $('#sqlPanel').innerHTML = state.sql.map((it) =>
      '<div class="sql-card"><div class="sql-head"><span class="t">' + esc(it.title) + '</span>' +
      '<button class="btn btn-soft btn-sm" data-sql="' + esc(it.id) + '">▶ 运行</button></div>' +
      '<pre>' + esc(it.sql) + '</pre>' +
      '<details><summary>只读校验 SQL（点「运行」实际执行的就是这条 SELECT）</summary><pre>' + esc(it.audit_sql) + '</pre></details>' +
      '<div class="sql-result" id="sqlRes-' + esc(it.id) + '">' + sqlResultHtml(it.id) + '</div></div>').join('');
  }
  async function runSql(id) {
    state.sqlRun[id] = { loading: true };
    let box = document.getElementById('sqlRes-' + id);
    if (box) box.innerHTML = sqlResultHtml(id);
    try {
      const res = await A.api('/api/sql/run', { method: 'POST', body: JSON.stringify({ id }) });
      state.sqlRun[id] = res;
    } catch (e) { state.sqlRun[id] = { error: e.message }; }
    box = document.getElementById('sqlRes-' + id);
    if (box) box.innerHTML = sqlResultHtml(id);
  }

  /* ---------------- n8n 控制台 ---------------- */
  function log(html) {
    const t = new Date().toTimeString().slice(0, 8);
    state.logs.push('<span class="dim">[' + t + ']</span> ' + html);
    if (state.logs.length > 40) state.logs.shift();
    const el = $('#n8nLog');
    if (el) { el.innerHTML = state.logs.join('\n'); el.scrollTop = el.scrollHeight; }
  }
  async function runHook() {
    const btn = $('#btnHook');
    A.setBtn(btn, true, '触发中…');
    log('<span class="hi">Webhook 触发</span> POST /recon-trigger → HTTP Request → POST /api/webhook/n8n <span class="dim">{"event":"etl.run","source":"n8n"}</span>');
    try {
      const res = await A.api('/api/webhook/n8n', { method: 'POST', body: JSON.stringify({ event: 'etl.run', source: 'n8n' }) });
      const r = res.run;
      log('<span class="ok">200 OK</span> · event=etl.run · diff_count=' + r.diff_count + ' · diff_amount_cny=' + r.diff_amount_cny + ' · ETL ' + r.duration_ms + ' ms（run #' + r.seq + '）');
      if (res.ai) {
        log(res.ai.mode === 'llm'
          ? '<span class="ok">ai.attribute → llm</span> · ' + esc(res.ai.model) + ' · ' + res.ai.updated + '/' + res.ai.diffs + ' 条 · ' + res.ai.latency_ms + ' ms'
          : '<span class="warn">ai.attribute → rule</span> · 规则兜底 ' + res.ai.fallback_filled + ' 条');
      }
      log('<span class="ok">IF diff_count &gt; 0 → true</span> → Set 汇总通知：<span class="hi">差异 ' + r.diff_count + ' 笔，金额 ' + A.fmtMoney(r.diff_amount_cny) + '，请财务复核</span>');
      await load();
      A.toast('n8n Webhook 已触发全链路 · 差异 ' + r.diff_count + ' 笔 · ETL ' + r.duration_ms + ' ms' + (res.ai && res.ai.mode === 'llm' ? ' · AI 归因 ' + res.ai.latency_ms + ' ms' : ''), 'ok', 3600);
    } catch (e) {
      log('<span class="warn">请求失败</span> · ' + esc(e.message));
      A.toast('Webhook 调用失败：' + e.message, 'err');
    }
    A.setBtn(btn, false);
  }

  /* ---------------- 事件 ---------------- */
  $$('#explorerSeg .seg-btn').forEach((btn) => btn.addEventListener('click', () => { state.exp.tab = btn.dataset.tab; renderExplorer(); }));
  $('#expQ').addEventListener('input', (e) => { state.exp.q = e.target.value.trim(); renderExplorer(); });
  $('#expPills').addEventListener('click', (e) => {
    const b = e.target.closest('.pill');
    if (b) { state.exp.platform = b.dataset.platform || ''; renderExplorer(); }
  });
  $('#sqlPanel').addEventListener('click', (e) => {
    const b = e.target.closest('[data-sql]');
    if (b) runSql(b.dataset.sql);
  });
  $('#btnHook').addEventListener('click', runHook);
  $('#btnRerunAi').addEventListener('click', () => A.runAi({ silent: false }));
  $('#upPlatform').addEventListener('change', () => { $('#btnSample').href = '/api/upload/sample?platform=' + $('#upPlatform').value; });
  $('#upFile').addEventListener('change', (e) => {
    const f = e.target.files[0] || null;
    state.up.file = f;
    $('#upFileName').textContent = f ? (f.name + '（' + Math.max(1, Math.round(f.size / 1024)) + ' KB）') : '选择 CSV 文件…';
  });
  $('#btnUpload').addEventListener('click', doUpload);
  $('#btnReset').addEventListener('click', doReset);

  load();
})();
