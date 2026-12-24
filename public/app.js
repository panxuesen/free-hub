// FreeHub 前端主程序：路由、外壳、对话页
import { renderMarkdown, esc } from './markdown.js';
import {
  $, $$, icon, fmtInt, fmtCompact, fmtMs, timeAgo, apiGet, toast, copyText, openModal, closeModal, bindCopyButtons,
} from './ui.js';
import * as pages from './pages.js';

const LS_CHATS = 'freehub.chats.v2';
const LS_CHAT_SETTINGS = 'freehub.chat.settings.v1';
const LS_CONV_CURRENT = 'freehub.chat.current.v1';

const state = {
  route: 'chat',
  overview: null,
  modelsCache: null,
  convs: loadJson(LS_CHATS, []),
  convId: loadJson(LS_CONV_CURRENT, null),
  chat: Object.assign(
    { model: 'auto', temperature: 0.7, maxTokens: 2048, thinking: 'auto', systemPrompt: '你是一个乐于助人、回答简洁准确的中文 AI 助手。' },
    loadJson(LS_CHAT_SETTINGS, {}),
  ),
  streaming: false,
  abort: null,
  cleanups: [],
  streamRaf: null,
};

function loadJson(k, fb) { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? fb; } catch { return fb; } }
function saveJson(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
function saveConvs() { state.convs = state.convs.slice(0, 60); saveJson(LS_CHATS, state.convs); }
function saveChatSettings() { saveJson(LS_CHAT_SETTINGS, state.chat); }
function uid() { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4); }

// ============================== 路由 ==============================
const PAGE_META = {
  chat: { title: '对话', sub: '与免费模型聊天 · 自动路由与回退' },
  dashboard: { title: '总览', sub: '' },
  providers: { title: '供应商', sub: '' },
  models: { title: '模型', sub: '' },
  usage: { title: '用量', sub: '' },
  logs: { title: '请求日志', sub: '' },
  docs: { title: '接入文档', sub: '' },
  settings: { title: '设置', sub: '' },
};

function parseHash() {
  const h = location.hash.replace(/^#\/?/, '');
  const [path, query] = h.split('?');
  return { route: path || 'chat', params: new URLSearchParams(query || '') };
}

function runCleanups() {
  for (const fn of state.cleanups) { try { fn(); } catch {} }
  state.cleanups = [];
}

async function router() {
  const { route, params } = parseHash();
  if (state.streaming) { try { state.abort?.abort(); } catch {} }
  runCleanups();
  state.route = PAGE_META[route] ? route : 'chat';
  $$('.nav-item').forEach((a) => a.classList.toggle('active', a.dataset.route === state.route));
  const view = $('#view');
  const topbar = $('#topbar');
  const actions = $('#page-actions');
  actions.innerHTML = '';
  view.className = '';
  view.innerHTML = '';
  closeModal();

  if (state.route === 'chat') {
    topbar.style.display = 'none';
    view.className = 'chat-view';
    renderChatView(view, params);
  } else {
    topbar.style.display = '';
    $('#page-title').textContent = PAGE_META[state.route].title;
    $('#page-sub').textContent = PAGE_META[state.route].sub || '';
    try {
      const page = await pages[state.route](ctx);
      $('#page-title').textContent = page.title || PAGE_META[state.route].title;
      $('#page-sub').textContent = page.sub || '';
      actions.innerHTML = page.actionsHtml || '';
      view.innerHTML = page.html || '';
      page.mount?.(view, actions, ctx);
    } catch (e) {
      console.error(e);
      view.innerHTML = `<div class="card card-pad"><div class="empty"><strong>页面加载失败</strong>${esc(e.message || '未知错误')}<div class="mt-12"><button class="btn btn-sm" onclick="location.reload()">重新加载</button></div></div></div>`;
    }
  }
  refreshShell();
}

const ctx = {
  navigate(hash) { location.hash = hash; },
  rerender(silent = false) { return router().catch(() => {}); },
  onCleanup(fn) { state.cleanups.push(fn); },
};

let shellBusy = false;
async function refreshShell() {
  if (shellBusy) return; shellBusy = true;
  try {
    const ov = await apiGet('/api/overview');
    state.overview = ov;
    $('#nav-providers-badge').textContent = `${ov.providers.connected}/${ov.providers.total}`;
    $('#foot-addr').textContent = `${ov.app.host}:${ov.app.port}`;
    $('#foot-status').textContent = `服务运行中 · 已接入 ${ov.providers.connected} 家`;
    $('#foot-dot').className = 'dot pulse' + (ov.providers.connected ? '' : ' amber');
  } catch {
    $('#foot-status').textContent = '无法连接本机服务';
    $('#foot-dot').className = 'dot rose';
  } finally { shellBusy = false; }
}

// ============================== 对话页 ==============================
function currentConv() { return state.convs.find((c) => c.id === state.convId) || null; }
function setCurrentConv(id) { state.convId = id || null; try { localStorage.setItem(LS_CONV_CURRENT, JSON.stringify(state.convId)); } catch {} }

function ensureConv() {
  let c = currentConv();
  if (!c) { c = { id: uid(), title: '新对话', createdAt: Date.now(), updatedAt: Date.now(), messages: [] }; state.convs.unshift(c); setCurrentConv(c.id); saveConvs(); }
  return c;
}

function modelDisplay() {
  const m = state.chat.model;
  if (m === 'auto') return { name: 'Auto · 自动路由', sub: '按候选链选择可用供应商' };
  const d = state.modelsCache?.models?.find((x) => x.canonical === m);
  if (d) {
    const avail = d.available;
    return { name: d.name, sub: `${d.vendor || ''} · ${avail ? '免费可用' : '需订阅/充值'}` };
  }
  return { name: m, sub: '' };
}

function renderChatView(view, params) {
  if (params.get('model')) { state.chat.model = params.get('model'); saveChatSettings(); }
  const qs = state.overview?.quotas || [];
  const hintQuota = qs.length ? qs.map((q) => (q.kind === 'usd' ? `${q.name} $${q.limit}/日` : `${q.name} ${fmtCompact(q.limit)} tokens/日`)).join(' · ') : '免费额度每日 5,000,000 tokens';
  const effortOptions = [['auto', '默认'], ['none', '关闭'], ['minimal', '极低'], ['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '特高'], ['max', '最高']];
  view.innerHTML = `
  <div class="chat-layout">
    <aside class="conv-panel">
      <button class="btn btn-primary btn-block" id="new-chat">${icon('plus', 15)} 新对话</button>
      <div class="conv-list" id="conv-list"></div>
      <div class="conv-foot">对话仅保存在本机浏览器</div>
    </aside>
    <section class="chat-main">
      <div class="chat-toolbar">
        <div class="row" style="gap:6px">
          <button class="opt-pill" id="btn-system" title="设置系统提示词">${icon('sliders', 13)} 系统提示词</button>
          <button class="opt-pill" id="btn-clear" title="清空当前对话消息">${icon('trash', 13)} 清空</button>
        </div>
      </div>
      <div class="messages" id="messages"></div>
      <div class="composer-wrap">
        <div class="composer">
          <textarea id="chat-input" rows="1" placeholder="给 DeepSeek V4.1 Flash 发消息…（Enter 发送，Shift+Enter 换行）"></textarea>
          <div class="composer-bar">
            <div class="composer-opts">
              <div class="composer-model" id="composer-model">
                <button class="model-btn" id="model-btn"></button>
                <div class="model-menu model-menu-up" id="model-menu" style="display:none"></div>
              </div>
              <select class="opt-pill" id="opt-thinking" aria-label="思考档位">${effortOptions.map(([id, name]) => `<option value="${id}">思考：${name}</option>`).join('')}</select>
              <button class="opt-pill" id="opt-temp" title="采样温度"></button>
              <button class="opt-pill" id="opt-max" title="最大输出 tokens（含思考）"></button>
            </div>
            <button class="send-btn" id="send-btn" title="发送">${icon('send', 16)}</button>
          </div>
        </div>
        <div class="composer-hint" id="composer-hint">自动路由按网关策略选择，繁忙或额度用尽时自动回退 · ${esc(hintQuota)} · 思考 token 计入输出</div>
      </div>
    </section>
  </div>`;

  const els = {
    list: $('#conv-list', view), messages: $('#messages', view), input: $('#chat-input', view),
    send: $('#send-btn', view), modelBtn: $('#model-btn', view), modelMenu: $('#model-menu', view),
    thinking: $('#opt-thinking', view), temp: $('#opt-temp', view), max: $('#opt-max', view),
  };

  // ---- 模型选择 ----
  const paintModelBtn = () => {
    const d = modelDisplay();
    els.modelBtn.innerHTML = `<span class="stat-icon" style="width:26px;height:26px;border-radius:8px">${icon('sparkles', 14)}</span><span style="text-align:left;min-width:0"><span style="display:block;line-height:1.2">${esc(d.name)}</span><span class="mb-sub">${esc(d.sub)}</span></span><span style="color:var(--text-3);margin-left:2px">${icon('chevronDown', 12)}</span>`;
    els.modelBtn.title = d.sub ? `${d.name} · ${d.sub}` : d.name;
  };
  const paintModelMenu = async () => {
    try { state.modelsCache = await apiGet('/api/models'); } catch { toast('加载模型列表失败', 'err'); }
    const models = state.modelsCache?.models || [];
    const cur = state.chat.model;
    const opt = (id, name, sub, badges, disabled = false) => `<div class="model-opt ${cur === id ? 'sel' : ''} ${disabled ? 'disabled' : ''}" data-model="${esc(id)}" ${disabled ? 'data-disabled="1"' : ''}>
      <div class="grow"><div class="mo-name">${esc(name)}</div><div class="mo-sub">${esc(sub)}</div></div>
      <div class="row" style="gap:5px">${badges}${cur === id ? `<span class="mo-check">${icon('check', 15)}</span>` : ''}</div></div>`;
    let html = `<div class="mm-label">推荐</div>` + opt('auto', 'Auto · 自动路由', '按候选链自动选择可用供应商，失败自动回退', '<span class="badge badge-violet">推荐</span>');
    const avail = models.filter((m) => m.available && m.modality === 'text');
    const locked = models.filter((m) => !m.available && m.modality === 'text');
    if (avail.length) {
      html += `<div class="mm-label">当前可用</div>`;
      for (const m of avail) {
        const pv = [...new Set(m.providers.filter((p) => p.connected && p.available).map((p) => p.providerName))].join(' / ');
        html += opt(m.canonical, m.name, `${pv || m.vendor} · 上下文 ${m.context ? fmtCompact(m.context) : '—'} · 最大输出 ${m.maxOutput ? fmtCompact(m.maxOutput) : '—'}`, m.free ? '<span class="badge badge-free">免费</span>' : '');
      }
    }
    if (locked.length) {
      html += `<div class="mm-label">需订阅或充值（当前密钥不可用）</div>`;
      for (const m of locked) html += opt(m.canonical, m.name, `${m.vendor || ''} · ${m.notes ? m.notes.slice(0, 42) : '上游返回 402 subscription_required'}`, `<span class="badge badge-slate">${icon('lock', 10)} 未解锁</span>`, true);
    }
    els.modelMenu.innerHTML = html;
    els.modelMenu.querySelectorAll('.model-opt').forEach((el) => {
      el.onclick = () => {
        if (el.dataset.disabled) { toast('该模型需要上游订阅或充值，当前密钥不可用；deepseek-v4.1-flash 可免费使用', 'info', 4200); return; }
        state.chat.model = el.dataset.model; saveChatSettings(); paintModelBtn(); els.modelMenu.style.display = 'none';
      };
    });
  };
  els.modelBtn.onclick = async (e) => {
    e.stopPropagation();
    const open = els.modelMenu.style.display === 'none';
    if (open) { await paintModelMenu(); els.modelMenu.style.display = ''; } else els.modelMenu.style.display = 'none';
  };
  document.addEventListener('click', (e) => { if (!e.target.closest('#model-menu') && !e.target.closest('#model-btn')) els.modelMenu.style.display = 'none'; });

  // ---- 参数 ----
  const paintOpts = () => {
    const legacy = { default: 'auto', on: 'high', off: 'none' };
    const th = legacy[state.chat.thinking] || state.chat.thinking;
    els.thinking.value = effortOptions.some(([id]) => id === th) ? th : 'auto';
    els.thinking.classList.toggle('on', els.thinking.value !== 'auto');
    els.temp.textContent = `温度 ${Number(state.chat.temperature).toFixed(1)}`;
    els.max.textContent = `最大输出 ${state.chat.maxTokens}`;
  };
  els.thinking.onchange = () => { state.chat.thinking = els.thinking.value; saveChatSettings(); paintOpts(); };
  els.temp.onclick = () => {
    openModal({
      title: '采样温度', sub: '数值越高回答越发散，越低越稳定；DeepSeek 官方建议通用场景 1.0 左右',
      body: `<div class="row"><input type="range" id="t-range" min="0" max="2" step="0.1" value="${state.chat.temperature}" style="flex:1"><b class="mono" id="t-val" style="width:38px;text-align:right">${Number(state.chat.temperature).toFixed(1)}</b></div>`,
      footer: `<button class="btn" data-close>取消</button><button class="btn btn-primary" id="t-ok">确定</button>`,
      onMount(modal) {
        const r = modal.querySelector('#t-range'), v = modal.querySelector('#t-val');
        r.oninput = () => { v.textContent = Number(r.value).toFixed(1); };
        modal.querySelector('#t-ok').onclick = () => { state.chat.temperature = Number(r.value); saveChatSettings(); paintOpts(); closeModal(); };
      },
    });
  };
  els.max.onclick = () => {
    openModal({
      title: '最大输出 tokens', sub: '包含思考过程与正文；DeepSeek V4.1 Flash 上限 393,216',
      body: `<label class="field"><span>max_tokens</span><input class="input mono" type="number" id="m-val" min="16" max="393216" step="64" value="${state.chat.maxTokens}"><div class="help">过小会导致思考未结束就被截断（content 为空）。建议 ≥ 1024。</div></label>`,
      footer: `<button class="btn" data-close>取消</button><button class="btn btn-primary" id="m-ok">确定</button>`,
      onMount(modal) {
        modal.querySelector('#m-ok').onclick = () => {
          const n = Math.max(16, Math.min(393216, Number(modal.querySelector('#m-val').value) || 2048));
          state.chat.maxTokens = n; saveChatSettings(); paintOpts(); closeModal();
        };
      },
    });
  };
  $('#btn-system', view).onclick = () => {
    openModal({
      title: '系统提示词', sub: '每次请求都会作为 system 消息放在最前面',
      body: `<label class="field"><span>system prompt</span><textarea class="textarea" id="sp-val" rows="6">${esc(state.chat.systemPrompt)}</textarea><div class="help">留空表示不发送 system 消息。</div></label>`,
      footer: `<button class="btn" data-close>取消</button><button class="btn btn-primary" id="sp-ok">保存</button>`,
      onMount(modal) { modal.querySelector('#sp-ok').onclick = () => { state.chat.systemPrompt = modal.querySelector('#sp-val').value.trim(); saveChatSettings(); closeModal(); toast('系统提示词已保存', 'ok', 1800); }; },
    });
  };
  $('#btn-clear', view).onclick = () => {
    const c = currentConv(); if (!c || !c.messages.length) return;
    if (state.streaming) return toast('正在生成中，请先停止', 'err');
    c.messages = []; c.updatedAt = Date.now(); saveConvs(); renderMessages(); renderConvList(); toast('已清空当前对话', 'ok', 1600);
  };

  // ---- 会话列表 ----
  const renderConvList = () => {
    if (!state.convs.length) { els.list.innerHTML = `<div class="small muted" style="padding:10px 8px;line-height:1.6">还没有对话记录。<br>发送第一条消息后会自动保存在这里。</div>`; return; }
    els.list.innerHTML = state.convs.map((c) => `<div class="conv-item ${c.id === state.convId ? 'active' : ''}" data-conv="${c.id}">
      <span class="ct">${esc(c.title || '新对话')}</span>
      <button class="cx" data-delconv="${c.id}" title="删除对话">${icon('trash', 13)}</button></div>`).join('');
    els.list.querySelectorAll('[data-conv]').forEach((el) => {
      el.onclick = (e) => {
        if (e.target.closest('[data-delconv]')) return;
        if (state.streaming) return toast('正在生成中，请先停止', 'err');
        setCurrentConv(el.dataset.conv); renderMessages(); renderConvList();
      };
    });
    els.list.querySelectorAll('[data-delconv]').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        if (state.streaming && b.dataset.delconv === state.convId) return toast('正在生成中，请先停止', 'err');
        state.convs = state.convs.filter((c) => c.id !== b.dataset.delconv);
        if (state.convId === b.dataset.delconv) setCurrentConv(state.convs[0]?.id || null);
        saveConvs(); renderConvList(); renderMessages();
      };
    });
  };
  $('#new-chat', view).onclick = () => {
    if (state.streaming) return toast('正在生成中，请先停止', 'err');
    setCurrentConv(null); renderMessages(); renderConvList(); els.input.focus();
  };

  // ---- 消息渲染 ----
  const SUGGESTS = [
    { t: '用三句话解释什么是 RAG', d: '检索增强生成的核心思想与适用场景', q: '请用三句话解释什么是 RAG（检索增强生成），并说明它适合解决什么问题。' },
    { t: '写一个 Python 快速排序', d: '带注释和复杂度分析', q: '请用 Python 写一个快速排序，带详细注释，并分析时间与空间复杂度。' },
    { t: '帮我润色一段工作周报', d: '让表达更简洁、有条理', q: '请帮我润色下面这段工作周报，让表达更简洁、有条理、突出重点：\n\n本周我主要做了接口联调和页面优化，修复了几个 bug，和产品对了下需求，下周准备上线。' },
    { t: '中译英：技术文档摘要', d: '翻译并保留专业术语', q: '把下面这段话翻译成地道的英文，保留专业术语：\n\n本网关对外提供 OpenAI 兼容接口，支持多供应商自动回退与每日免费额度保护。' },
  ];

  const metaHtml = (m) => {
    if (!m) return '';
    const parts = [];
    if (m.provider) parts.push(`<span class="badge badge-green">${esc(m.provider)}</span>`);
    if (m.model) parts.push(`<span class="mono">${esc(m.model)}</span>`);
    if (m.total != null) parts.push(`<span>${fmtInt(m.prompt || 0)} → ${fmtInt(m.completion || 0)} tokens</span>`);
    if (m.costUsd != null && m.costUsd > 0) parts.push(`<span class="green">$${m.costUsd < 0.001 ? m.costUsd.toFixed(6) : m.costUsd.toFixed(4)}</span>`);
    if (m.latencyMs != null) parts.push(`<span>${fmtMs(m.latencyMs)}</span>`);
    if (m.ttftMs != null) parts.push(`<span>首字 ${fmtMs(m.ttftMs)}</span>`);
    if (m.attempts > 1) parts.push(`<span class="amber">回退 ${m.attempts - 1} 次</span>`);
    if (m.reasoningTokens) parts.push(`<span>思考 ${fmtInt(m.reasoningTokens)} tokens</span>`);
    return parts.join('<span class="muted">·</span>');
  };

  const messageHtml = (m, idx, total) => {
    if (m.role === 'user') {
      return `<div class="msg user" data-msg="${m.id}"><div class="msg-avatar">你</div><div class="msg-body"><div class="msg-role">你</div><div class="msg-content">${esc(m.content)}</div></div></div>`;
    }
    const isLast = idx === total - 1;
    const showTyping = m.streaming && !m.content && !m.reasoning;
    const reasoningHtml = `<details class="reasoning" ${m.streaming && !m.content ? 'open' : ''} style="${m.reasoning ? '' : 'display:none'}"><summary>${icon('sparkles', 13)} 思考过程<span class="tiny muted" style="margin-left:auto">${m.reasoning ? m.reasoning.length + ' 字' : ''}</span></summary><div class="r-body">${esc(m.reasoning || '')}</div></details>`;
    const errHtml = m.error ? `<div class="badge badge-rose" style="margin:8px 0;white-space:normal;line-height:1.6;padding:8px 11px;border-radius:10px">${icon('alert', 13)} ${esc(m.error)}</div>` : '';
    const stoppedHtml = m.stopped ? `<span class="badge badge-amber">已停止生成</span>` : '';
    const actions = !m.streaming ? `<div class="msg-actions">
        ${m.content ? `<button data-act="copy" data-msgid="${m.id}" title="复制回答">${icon('copy', 13)} 复制</button>` : ''}
        ${isLast && !state.streaming ? `<button data-act="regen" title="重新生成">${icon('refresh', 13)} 重新生成</button>` : ''}
      </div>` : '';
    return `<div class="msg assistant" data-msg="${m.id}">
      <div class="msg-avatar">${icon('zap', 15)}</div>
      <div class="msg-body">
        <div class="msg-role">FreeHub 助手 ${stoppedHtml}${actions}</div>
        ${reasoningHtml}
        <div class="typing" style="${showTyping ? '' : 'display:none'}"><i></i><i></i><i></i></div>
        ${errHtml}
        <div class="md">${m.content ? renderMarkdown(m.content) : ''}</div>
        <div class="msg-meta" style="${m.meta ? '' : 'display:none'}">${metaHtml(m.meta)}</div>
      </div></div>`;
  };

  const nearBottom = () => { const el = els.messages; return el.scrollHeight - el.scrollTop - el.clientHeight < 140; };
  const scrollBottom = (force = false) => { if (force || nearBottom()) els.messages.scrollTop = els.messages.scrollHeight; };

  const heroHtml = () => `<div class="chat-hero">
      <h2>免费模型，一个入口</h2>
      <p>已接入 <b class="text-2">AMD Radeon Cloud</b>（每日 $5 额度）与 <b class="text-2">Inferaft</b>（每日 5M tokens 免费）两家的 <b class="text-2">DeepSeek V4.1 Flash</b>：1M 上下文、视觉、工具调用与推理。供应商繁忙或额度用尽时自动回退。</p>
      <div class="suggest-grid">${SUGGESTS.map((s, i) => `<div class="suggest" data-suggest="${i}"><div class="sg-t">${icon('sparkles', 13)} ${esc(s.t)}</div><div class="sg-d">${esc(s.d)}</div></div>`).join('')}</div>
      <div class="hero-feats"><span>${icon('shield', 13)} 双供应商自动回退</span><span>${icon('gift', 13)} 每日 $5 + 5M tokens 免费额度</span><span>${icon('lock', 13)} 密钥仅存本机</span><span>${icon('chart', 13)} 用量与成本可视化</span></div>
    </div>`;

  function renderMessages() {
    const c = currentConv();
    if (!c || !c.messages.length) { els.messages.innerHTML = heroHtml(); bindSuggests(); return; }
    els.messages.innerHTML = c.messages.map((m, i) => messageHtml(m, i, c.messages.length)).join('');
    scrollBottom(true);
  }
  function bindSuggests() {
    els.messages.querySelectorAll('[data-suggest]').forEach((el) => {
      el.onclick = () => { const s = SUGGESTS[Number(el.dataset.suggest)]; if (s && !state.streaming) sendMessage(s.q); };
    });
  }

  // ---- 流式更新（只改当前消息节点） ----
  let pendingUpdate = null;
  const updateStreamingMsg = (m) => {
    pendingUpdate = null;
    const el = els.messages.querySelector(`[data-msg="${m.id}"]`); if (!el) return;
    const md = el.querySelector('.md'); if (md) md.innerHTML = renderMarkdown(m.content || '');
    const r = el.querySelector('.reasoning');
    if (r) { r.style.display = m.reasoning ? '' : 'none'; const b = r.querySelector('.r-body'); if (b) b.textContent = m.reasoning || ''; }
    const typing = el.querySelector('.typing'); if (typing) typing.style.display = (m.streaming && !m.content && !m.reasoning) ? '' : 'none';
    scrollBottom();
  };
  const scheduleStreamUpdate = (m) => { if (!pendingUpdate) pendingUpdate = requestAnimationFrame(() => updateStreamingMsg(m)); };

  // ---- 发送 / 流式请求 ----
  const updateSendBtn = () => {
    if (state.streaming) { els.send.classList.add('stop'); els.send.innerHTML = icon('stop', 15); els.send.title = '停止生成'; }
    else { els.send.classList.remove('stop'); els.send.innerHTML = icon('send', 16); els.send.title = '发送'; }
  };

  async function runCompletion(conv, assistant) {
    state.streaming = true; updateSendBtn();
    const ac = new AbortController(); state.abort = ac;
    const t0 = performance.now();
    const history = conv.messages.filter((m) => m !== assistant && m.content && (m.role === 'user' || (m.role === 'assistant' && !m.error)));
    const msgs = [];
    if (state.chat.systemPrompt) msgs.push({ role: 'system', content: state.chat.systemPrompt });
    for (const m of history) msgs.push({ role: m.role, content: m.content });
    const body = { model: state.chat.model, messages: msgs, stream: true, temperature: state.chat.temperature, max_tokens: state.chat.maxTokens, reasoning_effort: els.thinking.value };

    try {
      const res = await fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal });
      const provider = res.headers.get('X-Hub-Provider') || '';
      const hubModel = res.headers.get('X-Hub-Model') || '';
      const attempts = Number(res.headers.get('X-Hub-Attempts') || '1');
      if (!res.ok) {
        let msg = `请求失败（HTTP ${res.status}）`;
        try { const j = await res.json(); msg = j.error?.message || msg; } catch {}
        throw new Error(msg);
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '', usage = null, ttft = null;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let j; try { j = JSON.parse(payload); } catch { continue; }
          if (j.error) throw new Error(j.error.message || '上游返回错误');
          if (j.usage) usage = j.usage;
          const d = j.choices?.[0]?.delta;
          if (d) {
            const c = typeof d.content === 'string' ? d.content : '';
            const r = typeof d.reasoning_content === 'string' ? d.reasoning_content : typeof d.reasoning === 'string' ? d.reasoning : '';
            if (c || r) {
              if (ttft == null) ttft = Math.round(performance.now() - t0);
              assistant.content += c; assistant.reasoning += r;
              scheduleStreamUpdate(assistant);
            }
          }
        }
      }
      assistant.meta = {
        provider, model: hubModel || state.chat.model, latencyMs: Math.round(performance.now() - t0), ttftMs: ttft,
        prompt: usage?.prompt_tokens, completion: usage?.completion_tokens, total: usage?.total_tokens,
        costUsd: Number(usage?.cost || 0) || null,
        attempts, reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens,
      };
      if (!assistant.content && !assistant.reasoning) assistant.error = '模型没有返回内容（可能 max_tokens 太小被思考耗尽，可在「最大输出」中调大后重试）';
    } catch (e) {
      if (e.name === 'AbortError') {
        assistant.stopped = true;
        assistant.meta = { provider: '', model: '', latencyMs: Math.round(performance.now() - t0) };
      } else {
        assistant.error = e.message || '请求失败';
      }
    } finally {
      assistant.streaming = false;
      state.streaming = false; state.abort = null; updateSendBtn();
      conv.updatedAt = Date.now(); saveConvs();
      renderMessages(); renderConvList();
      els.input.focus();
    }
  }

  async function sendMessage(text) {
    text = (text || '').trim();
    if (!text || state.streaming) return;
    els.modelMenu.style.display = 'none';
    const conv = ensureConv();
    if (!conv.messages.length) { conv.title = text.replace(/\s+/g, ' ').slice(0, 22); }
    conv.messages.push({ id: uid(), role: 'user', content: text, ts: Date.now() });
    const assistant = { id: uid(), role: 'assistant', content: '', reasoning: '', streaming: true, meta: null, ts: Date.now() };
    conv.messages.push(assistant);
    conv.updatedAt = Date.now();
    saveConvs();
    els.input.value = ''; autoResize();
    renderMessages(); renderConvList();
    await runCompletion(conv, assistant);
  }

  // ---- 事件绑定 ----
  const autoResize = () => { els.input.style.height = 'auto'; els.input.style.height = Math.min(200, els.input.scrollHeight) + 'px'; };
  els.input.addEventListener('input', autoResize);
  els.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!state.streaming) sendMessage(els.input.value); }
  });
  els.send.onclick = () => { els.modelMenu.style.display = 'none'; if (state.streaming) { try { state.abort?.abort(); } catch {} } else sendMessage(els.input.value); };
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') els.modelMenu.style.display = 'none'; });

  els.messages.addEventListener('click', (e) => {
    const copyBtn = e.target.closest('.code-copy');
    if (copyBtn) { const code = copyBtn.closest('.code-block')?.querySelector('pre code'); if (code) copyText(code.textContent, '代码已复制'); return; }
    const act = e.target.closest('[data-act]');
    if (act) {
      const conv = currentConv(); if (!conv) return;
      const msg = conv.messages.find((m) => m.id === act.dataset.msgid) || conv.messages[conv.messages.length - 1];
      if (act.dataset.act === 'copy' && msg) { copyText(msg.content || '', '回答已复制'); return; }
      if (act.dataset.act === 'regen' && !state.streaming) {
        const last = conv.messages[conv.messages.length - 1];
        if (!last || last.role !== 'assistant') return;
        const lastUser = [...conv.messages].reverse().find((m) => m.role === 'user');
        if (!lastUser) return;
        conv.messages.pop();
        const assistant = { id: uid(), role: 'assistant', content: '', reasoning: '', streaming: true, meta: null, ts: Date.now() };
        conv.messages.push(assistant); saveConvs(); renderMessages();
        runCompletion(conv, assistant);
      }
    }
  });

  paintModelBtn(); paintOpts(); renderConvList(); renderMessages(); updateSendBtn();
  setTimeout(() => els.input.focus(), 80);
}

// ============================== 启动 ==============================
window.addEventListener('hashchange', () => router().catch(console.error));
bindCopyButtons(document);
if (!location.hash) location.hash = '#/chat';
router().catch((e) => { console.error(e); $('#view').innerHTML = `<div class="empty"><strong>加载失败</strong>${esc(e.message || '')}</div>`; });
setInterval(() => { if (state.route !== 'chat' || !state.streaming) refreshShell(); }, 20000);
