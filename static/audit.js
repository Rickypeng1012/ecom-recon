/* 权限与审计页：角色权限矩阵 + 一键切换身份 + 审计日志（可筛选） */
(function () {
  'use strict';
  const A = window.App;
  const { $, esc } = A;

  A.mountNav('audit');
  A.onRefresh(load);

  const PERM_COLS = ['review_confirm', 'review_processing', 'review_ignore', 'review_reset', 'etl_run', 'ai_run', 'export', 'upload'];
  const PERM_SHORT = {
    review_confirm: '确认差异', review_processing: '标记处理中', review_ignore: '忽略差异', review_reset: '重置待处理',
    etl_run: '重跑 ETL', ai_run: 'AI 归因', export: '导出 CSV', upload: '导入账单',
  };
  const CAT = {
    review: ['review.confirmed', 'review.ignored', 'review.processing', 'review.open'],
    etl: ['etl.run', 'ai.attribute', 'webhook.etl.run', 'webhook.ai.attribute'],
    upload: ['upload.statement', 'upload.reset', 'export.csv'],
  };
  const state = { roles: null, events: [], total: 0, cat: '' };

  async function load() {
    const [ov, roles, audit] = await Promise.all([A.api('/api/overview'), A.api('/api/roles'), A.api('/api/audit?limit=80')]);
    if (ov && !ov.empty) A.fillTopbar(ov);
    state.roles = roles;
    state.events = audit.items || [];
    state.total = audit.total || 0;
    if (A.state.roles) A.state.roles = roles;   // 与顶栏角色表保持同步
    renderMatrix();
    renderAudit();
  }

  function renderMatrix() {
    const cur = A.state.role;
    const info = A.roleInfo();
    const head = '<thead><tr><th>角色 / 身份</th>' + PERM_COLS.map((k) => '<th>' + PERM_SHORT[k] + '</th>').join('') + '<th></th></tr></thead>';
    const body = state.roles.roles.map((r) => {
      const m = state.roles.matrix[r.id] || [];
      return '<tr class="' + (r.id === cur ? 'current' : '') + '">' +
        '<td><div class="role-cell"><span class="avatar" style="background:linear-gradient(135deg,#6366f1,#8b5cf6)">' + esc(r.avatar) + '</span>' +
        '<div><b>' + esc(r.label) + ' · ' + esc(r.person) + (r.id === cur ? ' <span class="chip chip-indigo">当前身份</span>' : '') + '</b><i>' + esc(r.desc) + '</i></div></div></td>' +
        PERM_COLS.map((k) => '<td>' + (m.indexOf(k) >= 0 ? '<span class="perm-yes">✓</span>' : '<span class="perm-no">—</span>') + '</td>').join('') +
        '<td>' + (r.id === cur ? '<span class="hint">使用中</span>' : '<button class="btn btn-soft btn-sm" data-switch-role="' + r.id + '">切换为此身份</button>') + '</td></tr>';
    }).join('');
    $('#matrixTable').innerHTML = head + '<tbody>' + body + '</tbody>';
    $('#matrixMeta').textContent = '当前身份：' + info.label + ' · ' + info.person;
  }

  function renderAudit() {
    let items = state.events;
    if (state.cat) { const allow = CAT[state.cat] || []; items = items.filter((e) => allow.indexOf(e.action) >= 0); }
    $('#auditSummary').innerHTML = '累计 <b>' + state.total + '</b> 条 · 当前显示 <b>' + items.length + '</b> 条';
    if (!items.length) { $('#auditBody').innerHTML = '<tr><td colspan="6" class="empty">暂无审计记录</td></tr>'; return; }
    $('#auditBody').innerHTML = items.map((e) => {
      const label = A.AUDIT_ACTION[e.action] || e.action;
      const tone = e.action.indexOf('review.') === 0 ? 'chip-blue' : e.action.indexOf('upload') === 0 ? 'chip-purple' : e.action.indexOf('export') === 0 ? 'chip-gray' : 'chip-ok';
      const from = e.from_state ? ((A.REVIEW[e.from_state] || {}).label || e.from_state) : '';
      const to = e.to_state ? ((A.REVIEW[e.to_state] || {}).label || e.to_state) : '';
      const isOrder = /^(TM|DY|AM)-\d{4}$/.test(String(e.target || ''));
      return '<tr><td class="mono">' + esc(e.ts) + '</td><td>' + esc(e.actor || e.role || '') + '</td>' +
        '<td><span class="chip ' + tone + '">' + esc(label) + '</span></td>' +
        '<td class="mono">' + (isOrder ? '<a href="/orders/' + e.target + '">' + esc(e.target) + '</a>' : esc(e.target || '—')) + '</td>' +
        '<td style="max-width:340px;white-space:normal">' + esc(e.detail || '') + '</td>' +
        '<td>' + (from || to ? '<span class="hint">' + esc(from || '—') + ' → </span><b>' + esc(to || '—') + '</b>' : '<span class="hint">—</span>') + '</td></tr>';
    }).join('');
  }

  $('#auditSeg').addEventListener('click', (e) => {
    const b = e.target.closest('.seg-btn');
    if (!b) return;
    state.cat = b.dataset.cat || '';
    A.$$('#auditSeg .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
    renderAudit();
  });
  $('#matrixTable').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-switch-role]');
    if (b) await A.setRole(b.dataset.switchRole);
  });

  load();
})();
