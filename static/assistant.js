/* AI 对账助手：流式对话 + 快捷提问 + 订单引用 + 数据上下文面板 */
(function () {
  'use strict';
  const A = window.App;
  const { $, esc, fmtMoney, fmtPct } = A;

  A.mountNav('assistant');
  A.onRefresh(loadCtx);

  const STORE_KEY = 'ecom_chat_v3';
  const SUGGEST = [
    '本期整体对账情况怎么样？',
    '哪个平台差异金额最大？主要原因是什么？',
    '重复结算有哪几笔？应该怎么处理？',
    'TM-1008 为什么退款了还在结算？',
    'AM-3008 只差 1.20 美元，需要人工查吗？',
    '按风险排序，今天最该先处理的三笔差异是什么？',
    '写一段 120 字以内、能直接发到财务群里的对账日报',
  ];

  const state = { msgs: [], streaming: false };
  $('#chatOrb').innerHTML = A.SPARK;

  /* ---------------- 本地会话恢复 ---------------- */
  try { state.msgs = JSON.parse(localStorage.getItem(STORE_KEY) || '[]') || []; } catch (e) { state.msgs = []; }

  function save() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state.msgs.slice(-24))); } catch (e) { /* ignore */ }
  }

  /* ---------------- 侧栏上下文 ---------------- */
  async function loadCtx() {
    let ov;
    try { ov = await A.api('/api/overview'); } catch (e) { return; }
    if (!ov || ov.empty) return;
    A.fillTopbar(ov);
    const k = ov.kpi;
    const kv = [
      ['对账周期', ov.date_range.min_date.slice(5) + ' ~ ' + ov.date_range.max_date.slice(5) + '（含双12）'],
      ['平台 / 店铺', '3 个平台 · ' + ov.stores.length + ' 家店铺'],
      ['去重后订单', k.orders + ' 单 · 一致 ' + k.matched_orders],
      ['一致率', fmtPct(k.match_rate)],
      ['差异', k.diff_count + ' 笔 · ' + fmtMoney(k.diff_amount_cny)],
      ['需人工复核', k.need_human + ' 笔'],
      ['GMV', fmtMoney(k.gmv)],
      ['净结算', fmtMoney(k.net_settlement)],
      ['毛利 / 毛利率', fmtMoney(k.gross_profit) + ' · ' + fmtPct(k.gross_margin)],
    ];
    $('#ctxKv').innerHTML = kv.map((x) => '<div class="ctx-kv"><span>' + x[0] + '</span><b>' + x[1] + '</b></div>').join('');
    const model = ov.ai.mode === 'llm' ? ov.ai.model : (ov.ai.model_configured || 'deepseek-chat');
    $('#ctxModel').textContent = ov.ai.available ? (model + '（已接入）') : '未配置 Key（规则兜底）';
    $('#chatMode').textContent = ov.ai.available ? '· DeepSeek 大模型已接入' : '· 规则应答模式';
    $('#sideSuggest').innerHTML = SUGGEST.map((s) =>
      '<button class="btn btn-soft btn-sm" style="justify-content:flex-start;text-align:left;white-space:normal;line-height:1.45" data-q="' + esc(s) + '">' + esc(s) + '</button>').join('');
    A.autoUpgradeAi(ov);
  }

  /* ---------------- 渲染 ---------------- */
  function heroHtml() {
    return '<div class="chat-hero"><div class="orb">' + A.SPARK + '</div>' +
      '<h2>有什么对账问题，直接问</h2>' +
      '<p>我已经读完本期 3 平台 5 家店铺的账单、ERP、银行回款和 16 笔差异</p>' +
      '<div class="suggest">' + SUGGEST.map((s) => '<button data-q="' + esc(s) + '">' + esc(s) + '</button>').join('') + '</div></div>';
  }

  function userHtml(m) {
    return '<div class="msg user"><div class="m-ava">林</div><div class="m-body"><div class="m-name">你 · 财务部</div>' +
      '<div class="bubble">' + esc(m.content).replace(/\n/g, '<br>') + '</div></div></div>';
  }

  function aiHtml(m, streaming) {
    const body = streaming ? (A.mdLite(m.content) + '<span class="typing"></span>') : A.mdLite(m.content);
    let meta = '';
    if (!streaming && m.meta) {
      meta = '<div class="msg-meta"><span>' + (m.meta.mode === 'llm' ? '由 ' + esc(m.meta.model || '大模型') + ' 结合本期数据流式生成' : '规则应答（未配置大模型 Key）') + '</span></div>';
    }
    return '<div class="msg ai" id="' + (streaming ? 'streamMsg' : '') + '"><div class="m-ava">' + A.SPARK + '</div><div class="m-body">' +
      '<div class="m-name">星城财务 Copilot</div><div class="bubble"' + (streaming ? ' id="streamBubble"' : '') + '>' + body + '</div>' + meta + '</div></div>';
  }

  function renderChat() {
    const box = $('#chatScroll');
    if (!state.msgs.length) { box.innerHTML = heroHtml(); return; }
    box.innerHTML = state.msgs.map((m) => (m.role === 'user' ? userHtml(m) : aiHtml(m, false))).join('');
    scrollBottom();
  }

  function scrollBottom() {
    const box = $('#chatScroll');
    box.scrollTop = box.scrollHeight;
  }

  /* ---------------- 发送 + 流式接收 ---------------- */
  async function send(text) {
    text = (text || '').trim();
    if (!text || state.streaming) return;
    state.streaming = true;
    $('#btnSend').disabled = true;
    $('#chatInput').value = '';
    autoGrow();

    state.msgs.push({ role: 'user', content: text });
    renderChat();

    const aiMsg = { role: 'assistant', content: '', meta: null };
    const box = $('#chatScroll');
    box.insertAdjacentHTML('beforeend', aiHtml(aiMsg, true));
    scrollBottom();
    state.msgs.push(aiMsg);
    const bubble = $('#streamBubble');

    const history = state.msgs.slice(0, -1).map((m) => ({ role: m.role, content: m.content })).slice(-8);
    try {
      const info = await A.streamChat(history, (delta) => {
        aiMsg.content += delta;
        if (bubble) bubble.innerHTML = A.mdLite(aiMsg.content) + '<span class="typing"></span>';
        scrollBottom();
      });
      aiMsg.meta = { mode: info.mode, model: info.model };
      if (!aiMsg.content) aiMsg.content = '（没有收到内容，请重试）';
    } catch (e) {
      aiMsg.content = '请求失败：' + e.message;
      aiMsg.meta = { mode: 'rule', model: null };
    }
    state.streaming = false;
    $('#btnSend').disabled = false;
    save();
    renderChat();
    $('#chatInput').focus();
  }

  /* ---------------- 输入框 ---------------- */
  function autoGrow() {
    const ta = $('#chatInput');
    ta.style.height = 'auto';
    ta.style.height = Math.min(120, Math.max(44, ta.scrollHeight)) + 'px';
  }

  /* ---------------- 事件 ---------------- */
  $('#chatScroll').addEventListener('click', (e) => {
    const b = e.target.closest('[data-q]');
    if (b) send(b.dataset.q);
  });
  $('#sideSuggest').addEventListener('click', (e) => {
    const b = e.target.closest('[data-q]');
    if (b) { send(b.dataset.q); $('#chatScroll').scrollIntoView({ behavior: 'smooth', block: 'start' }); }
  });
  $('#btnSend').addEventListener('click', () => send($('#chatInput').value));
  $('#chatInput').addEventListener('input', autoGrow);
  $('#chatInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send($('#chatInput').value); }
  });
  $('#btnClear').addEventListener('click', () => {
    state.msgs = [];
    save();
    renderChat();
    A.toast('会话已清空', 'info', 1600);
  });

  renderChat();
  autoGrow();
  loadCtx();
  // 首次进入且无历史会话时，自动问一句做演示（可在 1.2s 内点清空或直接继续）
  if (!state.msgs.length) {
    setTimeout(() => { if (!state.msgs.length && !state.streaming) send('本期整体对账情况怎么样？'); }, 700);
  }
})();
