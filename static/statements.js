/* 结算单页：按平台×店铺×半月周期汇总 应结 / 已回款 / 未回款 / 差异 / 状态 */
(function () {
  'use strict';
  const A = window.App;
  const { $, esc, fmtMoney, fmtInt, fmtPct } = A;

  A.mountNav('statements');
  A.onRefresh(load);

  const state = { data: null, half: '' };
  const TONE = { ok: 'chip-ok', warn: 'chip-warn', danger: 'chip-red' };

  async function load() {
    const [ov, st] = await Promise.all([A.api('/api/overview'), A.api('/api/statements')]);
    if (ov && !ov.empty) A.fillTopbar(ov);
    state.data = st;
    render();
    if (ov) A.autoUpgradeAi(ov);
  }

  function rows() {
    const all = (state.data && state.data.rows) || [];
    return state.half ? all.filter((r) => r.half === state.half) : all;
  }

  function render() {
    const st = state.data;
    if (!st || st.empty) { $('#stmtBody').innerHTML = '<tr><td colspan="11" class="empty">尚未执行 ETL</td></tr>'; return; }
    const list = rows();
    const s = st.summary;

    // 顶部 4 张汇总卡（按当前周期过滤重算）
    const net = list.reduce((a, r) => a + r.net_cny, 0);
    const recv = list.reduce((a, r) => a + r.received_cny, 0);
    const unpaid = list.reduce((a, r) => a + r.unpaid_cny, 0);
    const diffCny = list.reduce((a, r) => a + r.diff_cny, 0);
    const rate = net > 0 ? recv / net : 0;
    $('#stmtKpis').innerHTML =
      '<div class="kpi info"><div class="kpi-label">结算单</div><div class="kpi-value">' + list.length + ' 张</div><div class="kpi-sub">' + s.store_count + ' 家店铺 · ' + (state.half ? (state.half === 'H1' ? '上半月' : '下半月') : '2 个结算周期') + ' · 风险 ' + list.filter((r) => r.status_tone !== 'ok').length + ' 张</div></div>' +
      '<div class="kpi"><div class="kpi-label">应结净额（CNY）</div><div class="kpi-value">' + fmtMoney(net) + '</div><div class="kpi-sub">订单去重后按店铺汇总</div></div>' +
      '<div class="kpi good"><div class="kpi-label">已回款（回款率 ' + fmtPct(rate) + '）</div><div class="kpi-value">' + fmtMoney(recv) + '</div><div class="kpi-sub">银行流水逐笔匹配订单号</div></div>' +
      '<div class="kpi warn"><div class="kpi-label">未回款 / 差异金额</div><div class="kpi-value">' + fmtMoney(unpaid) + '</div><div class="kpi-sub">差异合计 ' + fmtMoney(diffCny) + '（仅平台账单侧订单）</div></div>';

    $('#stmtMeta').textContent = '当前 ' + list.length + ' 张 · 按 结算周期 → 平台 → 店铺 排序';

    $('#stmtBody').innerHTML = list.map((r) => {
      const payRate = r.net_cny > 0 ? Math.min(1, r.received_cny / r.net_cny) : 1;
      return '<tr class="clickable" data-store="' + esc(r.store) + '">' +
        '<td class="mono">' + esc(r.no) + '</td>' +
        '<td><span class="plat"><i style="background:' + (A.PLATFORM_COLOR[r.platform] || '#64748b') + '"></i>' + esc(r.platform_label) + '</span><div class="mini">' + esc(r.store_label) + '</div></td>' +
        '<td class="c-period"><span class="chip chip-gray">' + (r.half === 'H1' ? '上半月' : '下半月') + '</span><div class="mini">' + esc(r.period_label) + '</div></td>' +
        '<td class="num c-opt">' + r.orders + '</td>' +
        '<td class="num c-opt">' + fmtMoney(r.gmv_cny) + '</td>' +
        '<td class="num"><b>' + fmtMoney(r.net_cny) + '</b></td>' +
        '<td class="num">' + fmtMoney(r.received_cny) + '<div class="progress' + (payRate < 1 ? ' warn' : '') + '" style="margin-top:6px"><i style="width:' + Math.round(payRate * 100) + '%"></i></div></td>' +
        '<td class="num">' + (r.unpaid_cny > 0.005 ? '<span class="strong">' + fmtMoney(r.unpaid_cny) + '</span>' : '<span style="color:#94a3b8">—</span>') + '</td>' +
        '<td>' + (r.diff_count ? '<span class="chip chip-red">' + r.diff_count + ' 笔 · ' + fmtMoney(r.diff_cny) + '</span>' : '<span class="chip chip-ok">无差异</span>') + '</td>' +
        '<td><span class="chip ' + TONE[r.status_tone] + '">' + esc(r.status_label) + '</span></td>' +
        '<td style="color:#cbd5e1;font-size:16px">›</td>' +
        '</tr>';
    }).join('') || '<tr><td colspan="11" class="empty">该周期暂无结算单</td></tr>';

    const unpaidRows = list.filter((r) => r.unpaid_cny > 0.005).length;
    $('#stmtSummary').innerHTML = '应结 <b>' + fmtMoney(net) + '</b> · 已回款 <b>' + fmtMoney(recv) + '</b> · 未回款 <b>' + fmtMoney(unpaid) + '</b> · 待回款结算单 <b>' + unpaidRows + '</b> 张';
  }

  /* ---------------- 事件 ---------------- */
  $('#segHalf').addEventListener('click', (e) => {
    const b = e.target.closest('.seg-btn');
    if (!b) return;
    state.half = b.dataset.half || '';
    A.$$('#segHalf .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
    render();
  });
  $('#stmtBody').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-store]');
    if (tr) location.href = '/recon?store=' + encodeURIComponent(tr.dataset.store);
  });

  load();
})();
