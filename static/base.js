/* 星城影像 · Ecom Recon — 共享前端基础库（零依赖）：顶栏 / 角色切换 / 权限守卫 / 流式对话 / ETL 全链路 */
window.App = (function () {
  'use strict';

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  const PLATFORM = { tmall: '天猫', douyin: '抖音', amazon: '亚马逊' };
  const PLATFORM_COLOR = { tmall: '#c02626', douyin: '#0e7490', amazon: '#b45309' };
  const DIFF_TYPE = {
    DUPLICATE_SETTLEMENT: { label: '重复结算', color: '#c02626', desc: '同一订单在账单中出现多行（ROW_NUMBER rn>1）' },
    REFUND_STILL_SETTLED: { label: '已退款仍结算', color: '#b45309', desc: 'ERP 已退款，但平台仍按原净额结算' },
    MISSING_IN_ERP: { label: '平台有·ERP无单', color: '#1f4fd8', desc: '平台已结算，ERP 中查无此单（反连接）' },
    AMOUNT_MISMATCH: { label: '销售金额不符', color: '#0f766e', desc: '平台成交额与 ERP 销售额不一致' },
    MISSING_PAYOUT: { label: '平台已结·回款未到', color: '#7c5cbf', desc: '平台已结算，银行流水无对应回款' },
    PAYOUT_MISMATCH: { label: '回款金额不符', color: '#c2410c', desc: '银行回款小于平台净结算' },
    ERP_ONLY: { label: 'ERP有单·平台无结算', color: '#5b6474', desc: 'ERP 有已结算订单，平台账单无记录' },
  };
  const CATEGORY = {
    DUPLICATE_CHARGE: { label: '重复计费', color: '#c02626' },
    REFUND_TIMING: { label: '退款未冲回', color: '#b45309' },
    ORDER_SYNC: { label: '订单未同步', color: '#7c5cbf' },
    AMOUNT_DISCREPANCY: { label: '金额口径', color: '#1f4fd8' },
    PAYOUT_TIMING: { label: '回款时点', color: '#0e7490' },
    BANK_FEE: { label: '手续费/汇损', color: '#c2410c' },
  };
  const REVIEW = {
    open: { label: '待处理', cls: 'chip-warn' },
    processing: { label: '处理中', cls: 'chip-blue' },
    confirmed: { label: '已确认', cls: 'chip-ok' },
    ignored: { label: '已忽略', cls: 'chip-gray' },
  };
  const TRIGGER = { manual: '手动', startup: '冷启动', n8n: 'n8n Webhook', upload: '账单导入', reset: '恢复演示数据', cli: 'CLI', test: '测试' };
  const AUDIT_ACTION = {
    'review.confirmed': '确认差异', 'review.ignored': '忽略差异', 'review.processing': '标记处理中', 'review.open': '重置为待处理',
    'etl.run': '重新抽取 & 核算', 'ai.attribute': '重跑 AI 归因', 'export.csv': '导出差异 CSV',
    'upload.statement': '导入平台账单', 'upload.reset': '恢复演示数据',
    'webhook.etl.run': 'n8n 触发 ETL 全链路', 'webhook.ai.attribute': 'n8n 触发 AI 归因',
  };

  const SPARK = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M11 2.5l1.9 5.1L18 9.5l-5.1 1.9L11 16.5l-1.9-5.1L4 9.5l5.1-1.9z"/><path d="M18.5 14l.85 2.25L21.6 17.1l-2.25.85L18.5 20.2l-.85-2.25-2.25-.85 2.25-.85z"/></svg>';

  /* ---------------- 格式化 ---------------- */
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtMoney = (n, digits = 2) => (n == null ? '—' : '¥' + Number(n).toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits }));
  const fmt2 = (n) => (n == null ? '—' : Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const fmtAmt = (n, cur) => (n == null ? '—' : (cur === 'USD' ? '$' : '¥') + fmt2(n));
  const fmtPct = (x, d = 1) => (x == null ? '—' : (Number(x) * 100).toFixed(d) + '%');
  const fmtInt = (n) => Number(n || 0).toLocaleString('zh-CN');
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
  const deltaChip = (x) => {
    if (x == null) return '';
    const up = x >= 0;
    return '<span class="delta ' + (Math.abs(x) < 0.0005 ? 'flat' : up ? 'up' : 'down') + '">' + (up ? '▲' : '▼') + ' ' + Math.abs(x * 100).toFixed(1) + '%</span>';
  };

  /* ---------------- 状态（含演示身份） ---------------- */
  const state = {
    busy: '', aiBusy: false, overview: null, autoAiTried: false,
    role: localStorage.getItem('ecom_role') || 'lead',
    roles: null,   // /api/roles 返回：roles / matrix / perm_labels
  };
  let refreshFn = null;
  function onRefresh(fn) { refreshFn = fn; }
  async function doRefresh() {
    if (!refreshFn) return;
    try { await refreshFn(); } catch (e) { console.error('refresh failed', e); }
  }

  function roleInfo() {
    const rs = (state.roles && state.roles.roles) || [];
    return rs.find((r) => r.id === state.role) || { id: 'lead', label: '财务主管', person: '林琳', avatar: '林', perms: [] };
  }
  function can(perm) {
    if (!state.roles) return true;   // 角色表未加载完时先放行，加载后会重渲染并重新守卫
    const m = (state.roles.matrix || {})[state.role] || [];
    return m.indexOf(perm) >= 0;
  }
  function whyNot(perm) {
    const r = roleInfo();
    const pl = (state.roles && state.roles.perm_labels && state.roles.perm_labels[perm]) || perm;
    return '当前身份「' + r.label + '」无「' + pl + '」权限，需切换到有权限的角色（如财务主管）';
  }
  /** 给按钮/链接加权限守卫：无权限时置灰 + 点击只弹提示不执行 */
  function guard(el, perm) {
    if (!el) return;
    if (el.dataset.denied) { delete el.dataset.denied; el.classList.remove('is-disabled'); el.removeAttribute('aria-disabled'); el.removeAttribute('title'); }
    if (!can(perm)) {
      const hint = whyNot(perm);
      el.classList.add('is-disabled');
      el.setAttribute('aria-disabled', 'true');
      el.dataset.denied = hint;
      el.title = hint;
    }
  }

  /* ---------------- 网络 / 提示 ---------------- */
  async function api(path, opts) {
    opts = opts || {};
    const headers = Object.assign({ 'Content-Type': 'application/json', 'X-Role': state.role }, opts.headers || {});
    const res = await fetch(path, Object.assign({}, opts, { headers }));
    if (!res.ok) {
      let detail = '';
      try { const j = await res.json(); detail = j.detail || JSON.stringify(j); } catch (e) { detail = res.statusText; }
      throw new Error(detail || ('HTTP ' + res.status));
    }
    return res.json();
  }

  function toast(msg, kind = 'info', ms = 3600) {
    let box = $('#toasts');
    if (!box) { box = document.createElement('div'); box.id = 'toasts'; document.body.appendChild(box); }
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

  /* ---------------- 轻量 Markdown + 订单号引用 ---------------- */
  function mdLite(text) {
    let html = esc(text || '');
    html = html.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
    html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
    html = html.replace(/(^|\n)- (.+)/g, (m, p, item) => p + '<span class="li"><i>•</i>' + item + '</span>');
    html = html.replace(/\n/g, '<br>');
    html = html.replace(/\b(TM|DY|AM)-(\d{4})\b/g, (m, a, b) => '<a class="cite" href="/orders/' + a + '-' + b + '">' + a + '-' + b + '</a>');
    return html;
  }

  /* ---------------- AI 流式对话（SSE） ---------------- */
  async function streamChat(messages, onDelta) {
    const res = await fetch('/api/assistant/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Role': state.role },
      body: JSON.stringify({ messages }),
    });
    if (!res.ok || !res.body) {
      let d = '';
      try { d = (await res.json()).detail; } catch (e) { /* ignore */ }
      throw new Error(d || ('HTTP ' + res.status));
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const info = { mode: 'rule', model: null, error: null };
    while (true) {
      const r = await reader.read();
      if (r.done) break;
      buf += dec.decode(r.value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          let j;
          try { j = JSON.parse(line.slice(5)); } catch (e) { continue; }
          if (j.delta) onDelta(j.delta);
          if (j.done) { info.mode = j.mode || 'rule'; info.model = j.model || null; info.error = j.error || null; }
        }
      }
    }
    return info;
  }

  /* ---------------- 顶栏 + 角色切换 ---------------- */
  /* 主线 4 站常驻导航；结算单、权限审计是“被追问再开”的备用证据，收进「更多」 */
  const NAV_ITEMS = [
    ['dashboard', '/', '驾驶舱'],
    ['recon', '/recon', '对账工作台'],
    ['data', '/data', '数据管道'],
    ['assistant', '/assistant', 'AI 助手'],
  ];
  const NAV_MORE = [
    ['statements', '/statements', '结算单'],
    ['audit', '/audit', '权限与审计'],
  ];

  function mountNav(active) {
    const host = $('#topnav');
    if (!host) return;
    host.className = 'topnav';
    const moreActive = NAV_MORE.some((it) => it[0] === active);
    host.innerHTML =
      '<div class="nav-inner">' +
        '<a class="brand" href="/"><span class="brand-logo">星</span><span class="brand-text"><b>星城影像</b><i>Ecom Recon · 财务对账中台</i></span></a>' +
        '<nav class="tabs">' + NAV_ITEMS.map((it) =>
          '<a href="' + it[1] + '" class="' + (it[0] === active ? 'active ' : '') + (it[0] === 'assistant' ? 'tab-ai' : '') + '">' +
          (it[0] === 'assistant' ? SPARK : '') + it[2] + '</a>').join('') +
          '<span class="nav-more-wrap">' +
            '<button type="button" class="nav-more-btn' + (moreActive ? ' active' : '') + '" id="navMoreBtn" aria-haspopup="true" aria-expanded="false">更多<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg></button>' +
            '<div class="nav-more-menu" id="navMoreMenu">' +
              NAV_MORE.map((it) => '<a href="' + it[1] + '" class="' + (it[0] === active ? 'active' : '') + '">' + it[2] + '</a>').join('') +
            '</div>' +
          '</span>' +
        '</nav>' +
        '<div class="nav-right">' +
          '<span class="pill-status" id="navAi"><i class="dot"></i>AI：—</span>' +
          '<span class="pill-status" id="navPeriod"><i class="dot"></i>—</span>' +
          '<button class="btn btn-primary btn-sm" id="navEtl"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg><span>重新抽取</span></button>' +
          '<span class="role-wrap" id="roleWrap">' +
            '<button class="role-chip" id="roleChip" title="切换演示身份（演示态 RBAC，无需登录）">' +
              '<span class="avatar" id="roleAva">林</span>' +
              '<span class="role-text"><b id="roleName">财务主管</b><i id="rolePerson">林琳</i></span>' +
              '<svg class="role-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>' +
            '</button>' +
            '<div class="role-menu" id="roleMenu"></div>' +
          '</span>' +
        '</div>' +
      '</div>';
    $('#navEtl').addEventListener('click', runEtlFlow);
    const moreBtn = $('#navMoreBtn'), moreMenu = $('#navMoreMenu');
    if (moreBtn && moreMenu) {
      moreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const open = moreMenu.classList.toggle('show');
        moreBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
      moreMenu.addEventListener('click', (e) => { if (e.target.closest('a')) moreMenu.classList.remove('show'); });
      document.addEventListener('click', () => { moreMenu.classList.remove('show'); moreBtn.setAttribute('aria-expanded', 'false'); });
    }
    $('#roleChip').addEventListener('click', (e) => { e.stopPropagation(); const m = $('#roleMenu'); m.classList.toggle('show'); });
    $('#roleMenu').addEventListener('click', (e) => {
      const item = e.target.closest('[data-role-id]');
      if (item) { e.stopPropagation(); setRole(item.dataset.roleId); }
    });
    document.addEventListener('click', () => { const m = $('#roleMenu'); if (m) m.classList.remove('show'); });
    ensureModal();
    renderRoleChip();
    loadRoles();
  }

  async function loadRoles() {
    try {
      state.roles = await api('/api/roles');
      const ids = state.roles.roles.map((r) => r.id);
      if (ids.indexOf(state.role) < 0) { state.role = 'lead'; localStorage.setItem('ecom_role', 'lead'); }
    } catch (e) { /* 保持 fail-open */ }
    renderRoleChip();
    if (state.overview) doRefresh();   // 角色表就绪后重渲染页面，让权限守卫生效
    window.dispatchEvent(new CustomEvent('app:roles'));
  }

  function renderRoleChip() {
    const r = roleInfo();
    const ava = $('#roleAva'), nm = $('#roleName'), ps = $('#rolePerson'), menu = $('#roleMenu');
    if (!ava) return;
    ava.textContent = r.avatar || '林';
    nm.textContent = r.label;
    ps.textContent = r.person;
    if (!menu || !state.roles) return;
    menu.innerHTML = state.roles.roles.map((x) =>
      '<button class="role-item' + (x.id === state.role ? ' active' : '') + '" data-role-id="' + x.id + '">' +
        '<span class="avatar role-item-ava">' + esc(x.avatar) + '</span>' +
        '<span class="role-item-text"><b>' + esc(x.label) + ' · ' + esc(x.person) + '</b><i>' + esc(x.desc) + '</i></span>' +
        (x.id === state.role ? '<span class="role-check">✓</span>' : '') +
      '</button>').join('');
  }

  async function setRole(roleId) {
    if (!state.roles || roleId === state.role) { const m = $('#roleMenu'); if (m) m.classList.remove('show'); return; }
    const target = state.roles.roles.find((r) => r.id === roleId);
    if (!target) return;
    state.role = roleId;
    localStorage.setItem('ecom_role', roleId);
    const m = $('#roleMenu'); if (m) m.classList.remove('show');
    renderRoleChip();
    await doRefresh();
    toast('已切换演示身份：' + target.label + ' · ' + target.person + '（' + target.desc + '）', 'info', 3200);
  }

  function fillTopbar(ov) {
    if (!ov || ov.empty) return;
    state.overview = ov;
    const el = $('#navAi');
    if (!el) return;
    if (state.aiBusy) { el.className = 'pill-status busy'; el.innerHTML = '<i class="dot"></i>AI 归因中…'; }
    else if (ov.ai.mode === 'llm') { el.className = 'pill-status ok'; el.innerHTML = '<i class="dot"></i><span class="ai-txt-long">AI 大模型 · </span><span class="ai-txt-short">AI </span>' + ov.ai.llm_rows + '/' + ov.kpi.diff_count; }
    else { el.className = 'pill-status warn'; el.innerHTML = '<i class="dot"></i><span class="ai-txt-long">AI 规则兜底</span><span class="ai-txt-short">AI 规则</span>'; }
    const p = $('#navPeriod');
    if (p) p.innerHTML = '<i class="dot"></i>' + ov.date_range.min_date.slice(5) + '–' + ov.date_range.max_date.slice(5) + ' · 含双12';
    guard($('#navEtl'), 'etl_run');
  }

  function autoUpgradeAi(ov, opts) {
    if (!ov || !ov.ai || !ov.ai.available || ov.ai.mode === 'llm' || state.autoAiTried || state.aiBusy) return;
    state.autoAiTried = true;
    setTimeout(() => { runAi(Object.assign({ silent: true }, opts || {})); }, 260);
  }

  /* ---------------- ETL 弹窗 + 全链路 ---------------- */
  const STAGES = ['抽取 ODS', '清洗 · 去重', '加载维表', '三方对账', '差异归因'];

  function ensureModal() {
    if ($('#etlModal')) return;
    const div = document.createElement('div');
    div.id = 'etlModal';
    div.className = 'modal-mask';
    div.innerHTML = '<div class="modal"><div class="m-title"><i style="width:14px;height:14px;border:2px solid #bfdbfe;border-top-color:#2563eb;border-radius:50%;display:inline-block;animation:rot .7s linear infinite"></i><span id="etlModalTitle">ETL 全链路运行中</span></div>' +
      '<div class="m-sub">extract → clean（窗口函数去重）→ load → reconcile → attribute（规则占位）</div>' +
      '<div class="m-stages" id="etlStages"></div>' +
      '<div class="m-sum" id="etlSummary">&nbsp;</div>' +
      '<div class="m-close"><button class="btn btn-soft btn-sm" id="etlModalClose" style="display:none">关闭</button></div></div>';
    document.body.appendChild(div);
    div.addEventListener('click', (e) => { if (e.target === div) closeEtlModal(); });
    $('#etlModalClose').addEventListener('click', closeEtlModal);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && div.classList.contains('show')) closeEtlModal(); });
  }

  function openEtlModal() {
    ensureModal();
    $('#etlStages').innerHTML = STAGES.map((n, i) =>
      '<div class="m-stage"><div class="m-idx"><span>' + (i + 1) + '</span></div><div class="m-label">' + n + '</div><div class="m-meta">等待中</div></div>').join('');
    $('#etlSummary').innerHTML = '&nbsp;';
    $('#etlModalTitle').textContent = 'ETL 全链路运行中';
    $('#etlModalClose').style.display = 'none';
    $('#etlModal').classList.add('show');
  }
  function closeEtlModal() { const m = $('#etlModal'); if (m) m.classList.remove('show'); }

  async function animateEtl(run) {
    const rows = $$('#etlStages .m-stage');
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i], st = (run.steps || [])[i] || { rows: '-', duration_ms: 0 };
      row.classList.add('active');
      await sleep(i === 0 ? 150 : 220);
      row.classList.remove('active');
      row.classList.add('done');
      row.querySelector('.m-idx').innerHTML = '<span>✓</span>';
      row.querySelector('.m-meta').textContent = st.rows + ' 行 · ' + st.duration_ms + ' ms' + (st.extra ? ' · ' + st.extra : '');
    }
    $('#etlSummary').innerHTML = '完成 · <b>' + run.raw_rows + '</b> 行原始 → <b>' + run.clean_rows + '</b> 行清洗（拒收 <b>' + run.rejected_rows + '</b> · 重复 <b>' + run.dup_rows + '</b>）→ <b>' + run.diff_count + '</b> 笔差异（<b>' + fmtMoney(run.diff_amount_cny) + '</b>）· 总耗时 <b>' + run.duration_ms + ' ms</b>';
    $('#etlModalTitle').textContent = 'ETL 完成 ✓';
    $('#etlModalClose').style.display = '';
  }

  async function runEtlFlow() {
    if (state.busy) return;
    state.busy = 'etl';
    const btn = $('#navEtl');
    setBtn(btn, true, '核算中…');
    openEtlModal();
    try {
      const res = await api('/api/etl/run', { method: 'POST' });
      await animateEtl(res.run);
      await doRefresh();
      await sleep(560);
      closeEtlModal();
      if (state.overview && state.overview.ai && state.overview.ai.available) {
        await runAi({ silent: false });
      } else {
        toast('ETL 完成（规则引擎归因）· 未配置 LLM_API_KEY', 'warn', 3600);
      }
    } catch (e) {
      closeEtlModal();
      toast(e.message || 'ETL 失败', 'err', 5000);
    } finally {
      state.busy = '';
      setBtn(btn, false);
      if (state.overview) fillTopbar(state.overview);
    }
  }

  async function runAi(opts) {
    opts = opts || {};
    if (state.aiBusy) return null;
    state.aiBusy = true;
    if (state.overview) fillTopbar(state.overview);
    let a = null;
    try {
      const res = await api('/api/ai/attribute', { method: 'POST' });
      a = res.ai;
    } catch (e) {
      toast(e.message || 'AI 归因失败', 'err', 5000);
    } finally {
      state.aiBusy = false;
      await doRefresh();
      if (state.overview) fillTopbar(state.overview);
    }
    if (a) {
      if (a.mode === 'llm') toast('AI 归因完成 · ' + a.model + ' · ' + a.updated + '/' + a.diffs + ' 条 · ' + a.latency_ms + ' ms', 'ok', 3000);
      else if (a.ai_available) toast('大模型调用失败（重试 ' + a.attempts + ' 次），已降级规则引擎', 'warn', 5000);
      else if (!opts.silent) toast('未配置 LLM_API_KEY，使用规则引擎', 'warn', 2600);
    }
    return a;
  }

  /* ---------------- 全局：悬浮提示 / 权限拦截 ---------------- */
  function bindTip() {
    const tip = document.createElement('div');
    tip.id = 'tip'; tip.className = 'tip';
    document.body.appendChild(tip);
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
      tip.style.left = Math.max(6, x) + 'px';
      tip.style.top = Math.max(6, y) + 'px';
    });
    document.addEventListener('mouseout', (e) => {
      const t = e.target.closest ? e.target.closest('[data-tip]') : null;
      if (t) tip.classList.remove('show');
    });
    window.addEventListener('scroll', () => tip.classList.remove('show'), { passive: true });
  }

  bindTip();

  // 权限守卫：捕获阶段拦截被置灰元素的点击/回车，只弹提示
  document.addEventListener('click', (e) => {
    const denied = e.target.closest ? e.target.closest('[data-denied]') : null;
    if (!denied) return;
    e.preventDefault();
    e.stopPropagation();
    toast(denied.dataset.denied, 'warn', 3200);
  }, true);

  return {
    $, $$, PLATFORM, PLATFORM_COLOR, DIFF_TYPE, CATEGORY, REVIEW, TRIGGER, AUDIT_ACTION, SPARK, state,
    esc, fmtMoney, fmt2, fmtAmt, fmtPct, fmtInt, fmtWan, niceMax, sleep, hasSymbol, isDirtyOrder, visibleSpace, deltaChip,
    api, toast, setBtn, mdLite, streamChat,
    mountNav, fillTopbar, autoUpgradeAi, onRefresh, doRefresh, runEtlFlow, runAi,
    roleInfo, can, whyNot, guard, setRole,
    rawCell: function (v, dirty) {
      let s = String(v == null ? '' : v);
      if (dirty) {
        if (s !== s.trim()) s = visibleSpace(s);
        return '<td class="mono"><span class="dirty">' + esc(s) + '</span></td>';
      }
      return '<td class="mono">' + esc(s) + '</td>';
    },
  };
})();
