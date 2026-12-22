/* 对账工作台：筛选（类型 / 平台 / 店铺 / 状态 / 仅需人工 / 搜索 / 排序）+ 表格 + 跳订单详情 */
(function () {
  'use strict';
  const A = window.App;
  const { $, esc, fmtMoney, fmtAmt, fmt2 } = A;

  A.mountNav('recon');
  A.onRefresh(load);

  const params = new URLSearchParams(location.search);
  const filter = {
    type: params.get('type') || '',
    platform: params.get('platform') || '',
    store: params.get('store') || '',
    status: params.get('status') || '',
    q: params.get('q') || '',
    human: params.get('human') === '1',
    sort: params.get('sort') || 'amount_desc',
  };
  const state = { ov: null, diffs: [] };

  function syncUrl() {
    const p = new URLSearchParams();
    if (filter.type) p.set('type', filter.type);
    if (filter.platform) p.set('platform', filter.platform);
    if (filter.store) p.set('store', filter.store);
    if (filter.status) p.set('status', filter.status);
    if (filter.q) p.set('q', filter.q);
    if (filter.human) p.set('human', '1');
    if (filter.sort && filter.sort !== 'amount_desc') p.set('sort', filter.sort);
    const qs = p.toString();
    history.replaceState(null, '', '/recon' + (qs ? '?' + qs : ''));
  }

  async function load() {
    const res = await Promise.all([A.api('/api/overview'), A.api('/api/diffs')]);
    const ov = res[0];
    if (!ov || ov.empty) return;
    state.ov = ov;
    state.diffs = res[1].items || [];
    A.fillTopbar(ov);
    renderStoreOptions(ov);
    renderChips();
    renderPills();
    renderTable();
    A.autoUpgradeAi(ov);
  }

  function renderStoreOptions(ov) {
    const sel = $('#fStore');
    const cur = filter.store;
    sel.innerHTML = '<option value="">全部店铺</option>' + ov.stores.map((s) =>
      '<option value="' + esc(s.store) + '">' + esc(s.label) + '（' + esc(s.platform_label) + '）</option>').join('');
    sel.value = cur;
    // URL 里带了不存在的店铺时回落到全部
    if (sel.value !== cur) { filter.store = ''; sel.value = ''; }
  }

  function renderChips() {
    const counts = {};
    state.diffs.forEach((d) => { counts[d.diff_type] = (counts[d.diff_type] || 0) + 1; });
    const mk = (key, label, n, color) =>
      '<button class="chip-btn' + (filter.type === key ? ' active' : '') + '" data-type="' + key + '">' +
      (color ? '<span class="sw" style="background:' + color + '"></span>' : '') + esc(label) + '<b>' + n + '</b></button>';
    $('#typeChips').innerHTML = mk('', '全部', state.diffs.length, '') +
      Object.keys(A.DIFF_TYPE).map((k) => mk(k, A.DIFF_TYPE[k].label, counts[k] || 0, A.DIFF_TYPE[k].color)).join('');
  }

  function renderPills() {
    const items = [['', '全部平台', ''], ['tmall', '天猫', A.PLATFORM_COLOR.tmall], ['douyin', '抖音', A.PLATFORM_COLOR.douyin], ['amazon', '亚马逊', A.PLATFORM_COLOR.amazon]];
    $('#platformPills').innerHTML = items.map((x) =>
      '<button class="pill' + (filter.platform === x[0] ? ' active' : '') + '" data-platform="' + x[0] + '">' +
      (x[2] ? '<i style="background:' + x[2] + '"></i>' : '') + x[1] + '</button>').join('');
  }

  function filtered() {
    const q = (filter.q || '').toLowerCase();
    let items = state.diffs.filter((d) =>
      (!filter.type || d.diff_type === filter.type) &&
      (!filter.platform || d.platform === filter.platform) &&
      (!filter.store || d.store === filter.store) &&
      (!filter.human || d.ai_need_human) &&
      (!filter.status || (d.review_status || 'open') === filter.status) &&
      (!q || String(d.order_no).toLowerCase().includes(q) || String(d.detail || '').toLowerCase().includes(q) || String(d.ai_root_cause || '').toLowerCase().includes(q))
    );
    const cmp = {
      amount_desc: (a, b) => b.diff_amount_cny - a.diff_amount_cny,
      amount_asc: (a, b) => a.diff_amount_cny - b.diff_amount_cny,
      conf_asc: (a, b) => (a.ai_confidence || 0) - (b.ai_confidence || 0),
      order_asc: (a, b) => String(a.order_no).localeCompare(String(b.order_no)),
    }[filter.sort] || ((a, b) => b.diff_amount_cny - a.diff_amount_cny);
    return items.sort(cmp);
  }

  function renderTable() {
    const items = filtered();
    const sum = items.reduce((s, d) => s + (d.diff_amount_cny || 0), 0);
    $('#diffSummary').innerHTML = '筛选结果 <b>' + items.length + '</b> / ' + state.diffs.length + ' 笔 · 金额合计 <b>' + fmtMoney(sum) + '</b>';
    const tbody = $('#diffBody');
    if (!items.length) { tbody.innerHTML = '<tr><td colspan="13" class="empty">没有匹配的差异，试试清空筛选条件</td></tr>'; return; }
    tbody.innerHTML = items.map((d) => {
      const dt = A.DIFF_TYPE[d.diff_type] || { label: d.diff_type, color: '#64748b' };
      const cat = A.CATEGORY[d.ai_category] || { label: d.ai_category || '—', color: '#64748b' };
      const rev = A.REVIEW[d.review_status || 'open'] || A.REVIEW.open;
      return '<tr class="clickable" data-order="' + esc(d.order_no) + '">' +
        '<td class="mono">' + esc(d.order_no) + '</td>' +
        '<td><span class="plat"><i style="background:' + (A.PLATFORM_COLOR[d.platform] || '#64748b') + '"></i>' + esc(A.PLATFORM[d.platform] || d.platform) + '</span><div class="mini">' + esc(d.store_label || '') + '</div></td>' +
        '<td style="min-width:190px"><span class="chip" style="background:' + dt.color + '1a;color:' + dt.color + '">' + esc(dt.label) + '</span><div class="cause">' + esc(d.detail || '') + '</div></td>' +
        '<td class="mono c-amt">' + esc(d.currency) + '</td>' +
        '<td class="num c-amt">' + fmtAmt(d.statement_amount, d.currency) + '</td>' +
        '<td class="num c-amt">' + fmtAmt(d.erp_amount, d.currency) + '</td>' +
        '<td class="num c-amt">' + fmtAmt(d.received_amount, d.currency) + '</td>' +
        '<td class="num"><span class="strong">+' + fmtMoney(d.diff_amount_cny) + '</span>' + (d.currency === 'USD' ? '<div class="mini">原币 +$' + fmt2(d.diff_amount) + '</div>' : '') + '</td>' +
        '<td class="ai-cell"><span class="chip" style="background:' + cat.color + '1a;color:' + cat.color + '">' + esc(cat.label) + '</span><div class="cause">' + esc(d.ai_root_cause || '—') + '</div></td>' +
        '<td class="num c-conf">' + (d.ai_confidence == null ? '—' : Math.round(d.ai_confidence * 100) + '%') + '<div class="mini">' + (d.ai_mode === 'llm' ? 'LLM' : '规则') + '</div></td>' +
        '<td>' + (d.ai_need_human ? '<span class="chip chip-red">需人工</span>' : '<span class="chip chip-gray">自动</span>') + '</td>' +
        '<td><span class="chip ' + rev.cls + '">' + rev.label + '</span></td>' +
        '<td style="color:#cbd5e1;font-size:16px">›</td>' +
        '</tr>';
    }).join('');
  }

  /* ---------------- 事件 ---------------- */
  $('#typeChips').addEventListener('click', (e) => {
    const b = e.target.closest('.chip-btn');
    if (!b) return;
    filter.type = b.dataset.type || '';
    syncUrl(); renderChips(); renderTable();
  });
  $('#platformPills').addEventListener('click', (e) => {
    const b = e.target.closest('.pill');
    if (!b) return;
    filter.platform = b.dataset.platform || '';
    syncUrl(); renderPills(); renderTable();
  });
  $('#fStore').addEventListener('change', (e) => { filter.store = e.target.value; syncUrl(); renderTable(); });
  $('#fStatus').addEventListener('change', (e) => { filter.status = e.target.value; syncUrl(); renderTable(); });
  $('#fHuman').addEventListener('change', (e) => { filter.human = e.target.checked; syncUrl(); renderTable(); });
  $('#fQ').addEventListener('input', (e) => { filter.q = e.target.value.trim(); syncUrl(); renderTable(); });
  $('#fSort').addEventListener('change', (e) => { filter.sort = e.target.value; syncUrl(); renderTable(); });
  $('#diffBody').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-order]');
    if (tr) location.href = '/orders/' + tr.dataset.order;
  });

  // 次要筛选收进「更多筛选」；URL 带了次要筛选时自动展开，保证状态可见
  const moreBtn = $('#btnMoreFilter'), moreBox = $('#moreFilter');
  function setMore(open) {
    if (!moreBtn || !moreBox) return;
    moreBox.hidden = !open;
    moreBtn.classList.toggle('open', open);
    moreBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  if (moreBtn && moreBox) moreBtn.addEventListener('click', () => setMore(moreBox.hidden));
  if (filter.store || filter.status || filter.human || (filter.sort && filter.sort !== 'amount_desc')) setMore(true);

  // 初始回填控件
  $('#fStatus').value = filter.status;
  $('#fHuman').checked = filter.human;
  $('#fQ').value = filter.q;
  $('#fSort').value = filter.sort;

  load();
})();
