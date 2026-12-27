// 各功能页面：总览 / 供应商 / 模型 / 用量 / 日志 / 文档 / 设置
import {
  $, $$, esc, icon, fmtInt, fmtCompact, fmtPrice, fmtMs, timeAgo, fmtClock, fmtDateTime,
  avatarGrad, statusMeta, apiGet, apiPost, apiPut, apiDel, toast, copyText, openModal, closeModal,
} from './ui.js';

const PROVIDER_STATUS_ORDER = ['connected', 'blocked', 'manual', 'untested', 'error', 'offline'];

function providerStatus(p) {
  return p.connected ? 'connected' : (p.registration?.status || 'manual');
}

function statusBadge(status) {
  const m = statusMeta(status);
  return `<span class="badge ${m.badge}"><span class="dot ${m.dot}" style="width:5px;height:5px;box-shadow:none"></span>${m.label}</span>`;
}

// ============================== 图表 ==============================
function svgChart(series) {
  const W = 640, H = 200, padL = 46, padR = 14, padT = 14, padB = 26;
  const iw = W - padL - padR, ih = H - padT - padB;
  const n = series.length || 1;
  const maxTok = Math.max(1, ...series.map((d) => d.tokens));
  const maxReq = Math.max(1, ...series.map((d) => d.requests));
  const step = iw / n;
  const bw = Math.min(26, step * 0.46);
  const yTok = (v) => padT + ih - (v / maxTok) * ih;
  const yReq = (v) => padT + ih - (v / maxReq) * ih;
  let g = '';
  for (let i = 0; i <= 3; i++) {
    const y = padT + (ih / 3) * i;
    const val = maxTok * (1 - i / 3);
    g += `<line class="grid-line" x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}"/>`;
    g += `<text x="${padL - 7}" y="${y + 3.5}" text-anchor="end">${fmtCompact(Math.round(val))}</text>`;
  }
  let bars = '', labels = '', pts = [];
  series.forEach((d, i) => {
    const cx = padL + step * i + step / 2;
    const h = Math.max(0, (d.tokens / maxTok) * ih);
    const y = padT + ih - h;
    bars += `<rect class="bar ${d.tokens ? '' : 'bar-empty'}" x="${cx - bw / 2}" y="${d.tokens ? y : padT + ih - 2}" width="${bw}" height="${d.tokens ? h : 2}" rx="4"><title>${d.date} · ${fmtInt(d.tokens)} tokens · ${d.requests} 次请求</title></rect>`;
    labels += `<text x="${cx}" y="${H - 8}" text-anchor="middle">${d.date.slice(5)}</text>`;
    pts.push(`${cx},${yReq(d.requests)}`);
  });
  const line = series.some((d) => d.requests) ? `<polyline class="req-line" points="${pts.join(' ')}"/>` + series.map((d, i) => `<circle class="req-dot" cx="${padL + step * i + step / 2}" cy="${yReq(d.requests)}" r="${d.requests ? 2.6 : 0}"><title>${d.date} · ${d.requests} 次请求</title></circle>`).join('') : '';
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="用量趋势图">
    <defs><linearGradient id="barGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#818cf8"/><stop offset="1" stop-color="#0891b2"/></linearGradient></defs>
    ${g}${bars}${line}${labels}</svg>`;
}

// ---------- 免费额度卡片（tokens / 美元 / 次数；支持自适应额度） ----------
const PERIOD_LABEL = { daily: '每日', weekly: '每周', monthly: '每月', one_time: '一次性' };
function fmtQuotaVal(kind, v) {
  if (v == null) return '—';
  if (kind === 'usd') return `$${Number(v).toFixed(4)}`;
  if (kind === 'requests') return `${fmtInt(v)} 次`;
  return fmtCompact(v);
}
function quotaCard(q, routing) {
  const kind = q.kind || 'tokens';
  const per = PERIOD_LABEL[q.period] || '每日';
  const adaptive = !!q.adaptive || q.limit == null;
  const r = routing || null;
  const usedTxt = fmtQuotaVal(kind, q.used);
  const limitTxt = adaptive ? '自适应（无固定上限）' : (kind === 'usd' ? `$${Number(q.limit).toFixed(2)}` : kind === 'requests' ? `${fmtInt(q.limit)} 次` : `${fmtInt(q.limit)} tokens`);
  const remainTxt = adaptive ? '按上游信号自动熔断' : fmtQuotaVal(kind, q.remaining);
  const pct = adaptive ? 0 : Math.max(q.percent || 0, q.used > 0 ? 0.5 : 0);
  const statusBadge = r && r.status === 'exhausted'
    ? '<span class="badge badge-amber">额度已用尽 · 自动切换其它供应商</span>'
    : r && r.status === 'cooldown' ? '<span class="badge badge-rose">熔断冷却中</span>' : '';
  const badges = [
    `<span class="badge badge-free">${icon('sparkles', 12)} ${per}${adaptive ? '自适应额度' : ' ' + limitTxt.replace(' tokens', ' tokens')}</span>`,
    q.rpmLimit ? `<span class="badge badge-blue">${q.rpmLimit} RPM</span>` : '',
    q.upstreamRemainingUsd != null ? `<span class="badge badge-slate">上游剩余 $${Number(q.upstreamRemainingUsd).toFixed(4)}</span>` : '',
    q.rpmRemaining != null ? `<span class="badge badge-slate">RPM 余 ${q.rpmRemaining}/${q.rpmLimit}</span>` : '',
    q.resetAt ? `<span class="badge badge-slate">${new Date(q.resetAt).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })} 重置</span>` : '',
  ].filter(Boolean).join('');
  const link = q.provider === 'amd-radeon' ? '<a class="small" href="https://developer.amd.com.cn/radeon/tokenfactory" target="_blank" rel="noopener">Token Factory ↗</a>'
    : q.provider === 'inferaft' ? '<a class="small" href="https://inferaft.com/docs" target="_blank" rel="noopener">接口文档 ↗</a>'
    : q.provider === 'fortytwo' ? '<a class="small" href="https://platform.fortytwo.network" target="_blank" rel="noopener">充值 Credits ↗</a>'
    : q.provider === 'aethercompute' ? '<a class="small" href="https://aethercompute.com" target="_blank" rel="noopener">控制台 ↗</a>'
    : q.provider === 'zro' ? '<a class="small" href="https://zro.moonmath.ai/docs/api" target="_blank" rel="noopener">接口文档 ↗</a>'
    : q.provider === 'hms' ? '<a class="small" href="https://100milionseek.top/docs" target="_blank" rel="noopener">接口文档 ↗</a>' : '';
  const paid = q.free === false;
  const title = paid ? '预付费额度' : '免费额度';
  const limitTxtPaid = adaptive ? '按量计费（余额制）' : limitTxt;
  const remainTxtPaid = adaptive ? '按上游 402/429 自动熔断' : remainTxt;
  const badgesPaid = [
    `<span class="badge badge-slate">${icon('sparkles', 12)} ${paid ? '预付费 credits' : per + (adaptive ? '自适应额度' : ' ' + limitTxt.replace(' tokens', ' tokens'))}</span>`,
    q.rpmLimit ? `<span class="badge badge-blue">${q.rpmLimit} RPM</span>` : '',
    q.upstreamRemainingUsd != null ? `<span class="badge badge-slate">上游剩余 $${Number(q.upstreamRemainingUsd).toFixed(4)}</span>` : '',
    q.rpmRemaining != null ? `<span class="badge badge-slate">RPM 余 ${q.rpmRemaining}/${q.rpmLimit}</span>` : '',
    !adaptive && q.resetAt ? `<span class="badge badge-slate">${new Date(q.resetAt).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })} 重置</span>` : '',
  ].filter(Boolean).join('');
  const statusBadgePaid = r && r.status === 'exhausted'
    ? `<span class="badge badge-amber">${paid ? '余额不足 / 额度用尽' : '额度已用尽'} · 自动切换其它供应商</span>`
    : r && r.status === 'cooldown' ? '<span class="badge badge-rose">熔断冷却中</span>' : '';
  return `<div class="card">
    <div class="card-h"><h3>${icon(paid ? 'wallet' : 'gift', 16)} ${title}</h3><span class="hint">${esc(q.name)} · ${esc(q.model || '')}</span></div>
    <div class="card-b">
      <div class="quota-big">${usedTxt} <small>/ ${paid && adaptive ? limitTxtPaid : limitTxt}</small></div>
      <div class="quota-meta"><span>${adaptive ? `${per}已用` : `已用 ${q.percent}%`}</span><span>${adaptive ? (paid ? remainTxtPaid : remainTxt) : `剩余 ${remainTxt}`}</span></div>
      ${adaptive ? '' : `<div class="progress ${(q.percent > 80 || (r && r.status === 'exhausted')) ? 'warn' : ''}"><i style="width:${pct}%"></i></div>`}
      <div class="small muted" style="margin-top:11px;line-height:1.7">${esc(q.note || '')}</div>
      <div class="row mt-12" style="gap:8px;flex-wrap:wrap">${statusBadgePaid}${badgesPaid}${link}</div>
    </div>
  </div>`;
}

// ============================== 总览 ==============================
export async function dashboard(ctx) {
  const d = await apiGet('/api/overview');
  let key = '';
  try { key = (await apiGet('/api/keys/default')).key; } catch {}
  const t = d.today;
  const sc = d.providers.statusCount || {};
  const segTotal = Math.max(1, d.providers.total);
  const segColors = { connected: '#34d399', blocked: '#fbbf24', manual: '#64748b', untested: '#60a5fa', error: '#fb7185', offline: '#475569' };
  const segLabels = { connected: '已接入', blocked: '人机验证拦截', manual: '需人工注册', untested: '待完成', error: '注册入口故障', offline: '免费已下线' };
  const segBar = PROVIDER_STATUS_ORDER.filter((k) => sc[k]).map((k) => `<i style="width:${(sc[k] / segTotal) * 100}%;background:${segColors[k]}" title="${segLabels[k]} ${sc[k]}"></i>`).join('');
  const legend = PROVIDER_STATUS_ORDER.filter((k) => sc[k]).map((k) => `<span><span class="dot" style="background:${segColors[k]};box-shadow:none"></span>${segLabels[k]} <b style="color:var(--text)">${sc[k]}</b></span>`).join('');
  const rmap = Object.fromEntries((d.routing || []).map((r) => [r.id, r]));
  const routeBadge = (r) => {
    if (!r) return '';
    if (r.status === 'exhausted') return '<span class="badge badge-amber">额度用尽 · 自动切换</span>';
    if (r.status === 'cooldown') return '<span class="badge badge-rose">熔断冷却中 · 自动切换</span>';
    if (r.probe) return '<span class="badge badge-blue">半开探测</span>';
    return '<span class="badge badge-green">路由可用</span>';
  };
  const healthRows = d.health.length ? d.health.map((h) => {
    const r = h.routing || rmap[h.id] || null;
    const reasonLine = r && r.reasons && r.reasons.length ? r.reasons.join('；') : `${h.message || ''}${h.latencyMs ? ` · ${fmtMs(h.latencyMs)}` : ''} · ${timeAgo(h.checkedAt)}`;
    return `
    <div class="health-row">
      <div class="health-avatar" style="background:${avatarGrad(h.id)}">${esc(h.name.slice(0, 1))}</div>
      <div class="grow">
        <div class="row" style="gap:7px"><b style="font-size:13px">${esc(h.name)}</b>${routeBadge(r)}</div>
        <div class="small ${r && r.reasons && r.reasons.length ? 'amber' : 'muted'}" style="margin-top:2px;line-height:1.5">${esc(reasonLine)}</div>
      </div>
      <button class="btn btn-sm btn-ghost" data-copy="${esc(key)}" title="复制网关密钥">${icon('key', 14)}</button>
    </div>`;
  }).join('') : `<div class="empty"><strong>还没有接入任何供应商</strong>前往「供应商」页填写 API Key 即可开始使用</div>`;

  const recent = d.recentLogs.length ? `<div class="table-wrap"><table class="table">
    <thead><tr><th>时间</th><th>模型</th><th>供应商</th><th>状态</th><th class="num">Tokens</th><th class="num">耗时</th></tr></thead>
    <tbody>${d.recentLogs.map((l) => `<tr>
      <td class="mono small muted nowrap">${fmtDateTime(l.ts)}</td>
      <td><span class="mono small">${esc(l.model || l.canonical || '—')}</span></td>
      <td>${l.ok ? `<span class="badge badge-green">${esc(l.provider)}</span>` : `<span class="badge badge-rose">失败</span>`}${l.attempts?.length ? `<span class="tiny muted" style="margin-left:6px">回退 ${l.attempts.length} 次</span>` : ''}</td>
      <td>${l.ok ? `<span class="green small">成功</span>` : `<span class="rose small ellipsis" style="max-width:180px;display:inline-block;vertical-align:bottom" title="${esc(l.error || '')}">${esc(l.error || '失败')}</span>`}</td>
      <td class="num">${fmtInt(l.total)}</td>
      <td class="num">${fmtMs(l.latencyMs)}</td>
    </tr>`).join('')}</tbody></table></div>` : `<div class="empty"><strong>暂无请求记录</strong>在「对话」页发一条消息，或通过网关接口调用后这里会出现记录</div>`;

  const curl = `curl ${d.app.baseUrl}/chat/completions \\
  -H "Authorization: Bearer ${key || 'sk-hub-…'}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"auto","messages":[{"role":"user","content":"你好"}]}'`;

  const html = `
  <div class="stats-grid">
    <div class="card stat-card"><div class="stat-top"><span>今日请求</span><span class="stat-icon">${icon('activity', 16)}</span></div><div class="stat-value">${fmtInt(t.requests)}</div><div class="stat-foot">成功 ${fmtInt(t.ok)} · 失败 ${fmtInt(t.errors)}</div></div>
    <div class="card stat-card"><div class="stat-top"><span>今日 Token</span><span class="stat-icon cyan">${icon('zap', 16)}</span></div><div class="stat-value">${fmtCompact(t.tokens)}</div><div class="stat-foot">输入 ${fmtCompact(t.prompt)} · 输出 ${fmtCompact(t.completion)}${d.todayCostUsd ? ` · 成本 $${Number(d.todayCostUsd).toFixed(4)}` : ''}</div></div>
    <div class="card stat-card"><div class="stat-top"><span>今日成功率</span><span class="stat-icon green">${icon('shield', 16)}</span></div><div class="stat-value">${t.requests ? t.successRate : '—'}${t.requests ? '<small>%</small>' : ''}</div><div class="stat-foot">自动回退 ${fmtInt(d.recentLogs.filter((l) => l.attempts?.length).length)} 次（最近记录）</div></div>
    <div class="card stat-card"><div class="stat-top"><span>今日平均耗时</span><span class="stat-icon amber">${icon('clock', 16)}</span></div><div class="stat-value">${t.requests ? fmtMs(t.avgLatencyMs) : '—'}</div><div class="stat-foot">${t.avgTtftMs ? `平均首字 ${fmtMs(t.avgTtftMs)}` : '暂无流式首字数据'}</div></div>
  </div>

  <div class="dash-grid">
    <div class="quota-stack">
      ${(d.quotas || []).map((q) => quotaCard(q, rmap[q.provider])).join('')}
    </div>
    <div class="card">
      <div class="card-h"><h3>${icon('server', 16)} 已接入供应商</h3><span class="hint">${d.providers.connected} / ${d.providers.total} 家 · 额度用尽或出错自动轮换</span></div>
      <div class="card-b">
        ${healthRows}
        <div class="small muted mt-12" style="margin-bottom:6px">供应商接入进度（共 ${d.providers.total} 家）</div>
        <div class="seg-bar">${segBar}</div>
        <div class="legend">${legend}</div>
      </div>
    </div>
  </div>

  <div class="dash-grid">
    <div class="card">
      <div class="card-h"><h3>${icon('chart', 16)} 近 7 天用量</h3><div class="row small muted"><span><span class="dot" style="background:#818cf8;box-shadow:none;display:inline-block;vertical-align:middle"></span> Tokens</span><span><span class="dot" style="background:#fbbf24;box-shadow:none;display:inline-block;vertical-align:middle"></span> 请求数</span></div></div>
      <div class="card-b">${svgChart(d.series)}</div>
    </div>
    <div class="card">
      <div class="card-h"><h3>${icon('terminal', 16)} 快速开始</h3><a class="small" href="#/docs">完整接入文档 →</a></div>
      <div class="card-b">
        <div class="kv mb-12">
          <dt>Base URL</dt><dd><div class="copy-field"><code>${esc(d.app.baseUrl)}</code><button class="btn btn-sm btn-ghost" data-copy="${esc(d.app.baseUrl)}">${icon('copy', 14)}</button></div></dd>
          <dt>网关密钥</dt><dd><div class="copy-field"><code>${esc(key || 'sk-hub-…')}</code><button class="btn btn-sm btn-ghost" data-copy="${esc(key)}">${icon('copy', 14)}</button></div></dd>
        </div>
        <pre class="code">${esc(curl)}</pre>
        <div class="small muted mt-8">OpenAI 兼容：任何支持自定义 Base URL 的客户端（Cline、Cherry Studio、Chatbox、Open WebUI…）填上上面两项即可使用。</div>
      </div>
    </div>
  </div>

  <div class="card mt-16">
    <div class="card-h"><h3>${icon('activity', 16)} 最近请求</h3><a class="small" href="#/logs">查看全部 →</a></div>
    <div class="card-b" style="padding:10px 8px 6px">${recent}</div>
  </div>`;

  return { title: '总览', sub: '免费额度、接入状态与用量一目了然', actionsHtml: `<button class="btn btn-sm" data-action="refresh">${icon('refresh', 14)} 刷新</button><a class="btn btn-sm btn-primary" href="#/chat">${icon('chat', 14)} 去对话</a>`, html, mount(view, actions, c) { actions.querySelector('[data-action="refresh"]').onclick = () => c.rerender(); } };
}

// ============================== 供应商 ==============================
let providerFilter = 'all';

/** 供应商卡片拖拽排序（指针事件，支持鼠标与触屏；落位后持久化到服务端） */
function setupProviderDrag(view, onSaved) {
  const grid = view.querySelector('.providers-grid');
  if (!grid) return;
  let drag = null;
  const cards = () => [...grid.querySelectorAll('.prov-card[data-prov-id]')];
  const clearMarks = () => cards().forEach((el) => el.classList.remove('drop-before', 'drop-after'));

  // 计算当前指针 -> 应插入到哪张卡片之前/之后（排除被拖拽的卡片）
  const findDrop = (x, y, dragging) => {
    let best = null; let bestScore = Infinity;
    for (const el of cards()) {
      if (el === dragging) continue;
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2; const cy = r.top + r.height / 2;
      const inside = x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
      const d = inside ? 0 : Math.hypot((cx - x) / (r.width || 1), (cy - y) / (r.height || 1));
      // 卡片中心在指针左上方的稍优先，保证「拖到后面」时落在该卡片之后
      const score = d + ((cy <= y ? 0 : 1e-4));
      if (score < bestScore) { bestScore = score; best = { el, cx, cy, inside }; }
    }
    if (!best) return null;
    const before = best.inside ? x < best.cx : best.cy > y && Math.abs(best.cy - y) > 8;
    return { el: best.el, before };
  };

  // 视觉提示：开始拖拽后给 body 加 class，卡片显示抓取光标
  const finish = async () => {
    const d = drag; drag = null;
    if (!d) return;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    d.card.classList.remove('dragging');
    d.card.style.transform = '';
    clearMarks();
    if (!d.moved) return;
    const moved = Boolean(d.drop && d.drop.el && d.drop.el !== d.card);
    if (moved) {
      const { el, before } = d.drop;
      if (before) grid.insertBefore(d.card, el);
      else grid.insertBefore(d.card, el.nextElementSibling);
    }
    const order = cards().map((el) => el.dataset.provId);
    try {
      await apiPut('/api/providers/order', { order });
      toast(moved ? '已保存新的路由优先级顺序' : '顺序未变化', 'ok', 1600);
    } catch (e) { toast(e.message, 'err'); }
    onSaved?.();
  };

  const onMove = (ev) => {
    if (!drag) return;
    const dx = ev.clientX - drag.sx; const dy = ev.clientY - drag.sy;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < 6) return;
      drag.moved = true;
      drag.card.classList.add('dragging');
    }
    ev.preventDefault();
    drag.card.style.transform = `translate(${dx}px, ${dy}px)`;
    clearMarks();
    const drop = findDrop(ev.clientX, ev.clientY, drag.card);
    drag.drop = drop;
    if (drop?.el) drop.el.classList.add(drop.before ? 'drop-before' : 'drop-after');
  };
  const onUp = () => { finish(); };

  grid.addEventListener('pointerdown', (ev) => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    const card = ev.target.closest('.prov-card[data-prov-id]');
    if (!card) return;
    // 按钮、链接、开关、输入框上按下不触发拖拽
    if (ev.target.closest('button, a, input, select, textarea, label, .switch')) return;
    drag = { card, sx: ev.clientX, sy: ev.clientY, moved: false, drop: null };
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
  // 禁止原生拖拽图片/文本干扰
  grid.addEventListener('dragstart', (ev) => ev.preventDefault());
}

export async function providers(ctx) {
  const d = await apiGet('/api/providers');
  const list = d.providers;
  const count = (st) => list.filter((p) => providerStatus(p) === st).length;
  const filters = [
    ['all', '全部', list.length], ['connected', '已接入', count('connected')], ['blocked', '人机验证拦截', count('blocked')],
    ['manual', '需人工注册', count('manual')], ['other', '其他', list.length - count('connected') - count('blocked') - count('manual')],
  ];
  const filtered = list.filter((p) => {
    const st = providerStatus(p);
    if (providerFilter === 'all') return true;
    if (providerFilter === 'other') return !['connected', 'blocked', 'manual'].includes(st);
    return st === providerFilter;
  });

  const card = (p, index) => {
    const st = providerStatus(p);
    const models = [...new Set((p.models || []).map((m) => m.canonical || m.id))].map((id) => `<code>${esc(id)}</code>`).join('');
    const rt = p.connected ? p.routing : null;
    const routingBadge = rt ? (rt.status === 'exhausted' ? '<span class="badge badge-amber">额度用尽 · 已自动切换</span>' : rt.status === 'cooldown' ? '<span class="badge badge-rose">熔断冷却中 · 已自动切换</span>' : rt.probe ? '<span class="badge badge-blue">半开探测</span>' : '') : '';
    const routingLine = rt && rt.reasons && rt.reasons.length ? `<div class="small amber" style="line-height:1.55">⚡ ${esc(rt.reasons.join('；'))}</div>` : '';
    const windows = (rt?.windows || []).map((w) => {
      const per = PERIOD_LABEL[w.period] || '';
      const used = fmtQuotaVal(w.type, w.used);
      if (w.limit == null) return `<span class="badge badge-slate">${per}自适应额度 · 已用 ${used}</span>`;
      const lim = w.type === 'usd' ? `$${Number(w.limit).toFixed(2)}` : w.type === 'requests' ? `${fmtInt(w.limit)} 次` : fmtCompact(w.limit);
      return `<span class="badge ${w.ok ? 'badge-slate' : 'badge-amber'}">${per} ${used} / ${lim}${w.ok ? '' : ' · 已用尽'}</span>`;
    }).join('');
    const health = p.connected && p.health ? `<div class="small ${p.health.ok === false ? 'rose' : 'muted'}" style="line-height:1.5">${p.health.ok === false ? '⚠ ' : '✓ '}${esc(p.health.message || '')}${p.health.latencyMs ? ` · <b class="mono" data-latency="${esc(p.id)}" style="font-weight:600">${fmtMs(p.health.latencyMs)}</b>` : ''} · ${timeAgo(p.health.checkedAt)}</div>` : '';
    const chatTiming = p.connected && p.chatTiming ? [
      p.chatTiming.stream && `流式首字 ${fmtMs(p.chatTiming.stream.ms)}（${p.chatTiming.stream.samples} 次）`,
      p.chatTiming.complete && `普通响应 ${fmtMs(p.chatTiming.complete.ms)}（${p.chatTiming.complete.samples} 次）`,
    ].filter(Boolean).join(' · ') : '';
    const keyRow = p.connected ? `<div class="row wrap" style="gap:7px"><span class="prov-key">${icon('key', 12)} ${esc(p.keyMasked)}</span>${windows}<label class="switch" title="${p.enabled ? '已启用' : '已停用'}"><input type="checkbox" data-toggle="${esc(p.id)}" ${p.enabled ? 'checked' : ''}><i></i></label></div>` : '';
    const actions = p.connected
      ? `<button class="btn btn-sm" data-key="${esc(p.id)}">${icon('key', 13)} 更换密钥</button>
         <button class="btn btn-sm" data-test="${esc(p.id)}">${icon('refresh', 13)} 测试连接</button>
         ${rt && rt.status !== 'ok' ? `<button class="btn btn-sm" data-restore="${esc(p.id)}">${icon('play', 13)} 立即恢复</button>` : ''}
         ${p.registerUrl ? `<a class="btn btn-sm btn-ghost" href="${esc(p.registerUrl)}" target="_blank" rel="noopener">控制台 ${icon('external', 12)}</a>` : ''}`
      : `<button class="btn btn-sm btn-primary" data-key="${esc(p.id)}">${icon('key', 13)} 填写密钥</button>
         ${p.registerUrl ? `<a class="btn btn-sm" href="${esc(p.registerUrl)}" target="_blank" rel="noopener">${icon('external', 13)} 去注册</a>` : ''}`;
    return `<div class="card prov-card ${p.connected ? 'connected' : ''}" data-prov-id="${esc(p.id)}" draggable="true">
      <div class="prov-head">
        <span class="prov-grip" title="拖拽调整顺序（路由优先级）" aria-hidden="true">${icon('grip', 16)}</span>
        <div class="prov-avatar" style="background:${avatarGrad(p.id)}">${esc((p.name || '?').slice(0, 1).toUpperCase())}</div>
        <div class="grow">
          <div class="prov-name">${esc(p.name)} ${statusBadge(st)} ${routingBadge} ${p.free ? '<span class="badge badge-free">免费</span>' : ''}</div>
          <div class="prov-vendor">${esc(p.vendor || '')} · ${esc(p.region || '—')}${p.protocols?.length ? ` · ${esc(p.protocols.join(' / '))}` : ''}</div>
        </div>
        <div class="prov-result small" data-result="${esc(p.id)}"></div>
      </div>
      <div class="prov-quota"><b>${esc(p.quotaShort || '')}</b>${p.quota ? `<div class="small muted" style="margin-top:3px;color:#a9bcd6">${esc(p.quota)}</div>` : ''}</div>
      <div class="prov-url">${icon('globe', 13)} <code title="${esc(p.baseUrl)}">${esc(p.baseUrl)}</code><button class="btn btn-sm btn-ghost btn-icon" data-copy="${esc(p.baseUrl)}" title="复制 Base URL">${icon('copy', 12)}</button></div>
      <div class="prov-models">${models}</div>
      ${p.notes || p.registration?.detail ? `<div class="prov-detail">${esc(p.notes || p.registration.detail)}</div>` : ''}
      ${routingLine}${health}
      ${p.connected && p.chatTiming ? `<div class="small muted" title="最近 6 小时真实对话的耗时中位数">${esc(chatTiming || '暂无近期对话测速')}</div>` : ''}
      ${keyRow}
      <div class="prov-foot">${actions}
        <button class="btn btn-sm" data-edit="${esc(p.id)}">编辑</button>
        <button class="btn btn-sm" data-move="${esc(p.id)}" data-target="${esc(filtered[index - 1]?.id || '')}" data-before="true" ${index === 0 ? 'disabled' : ''} title="提高手动顺序优先级">上移</button>
        <button class="btn btn-sm" data-move="${esc(p.id)}" data-target="${esc(filtered[index + 1]?.id || '')}" data-before="false" ${index === filtered.length - 1 ? 'disabled' : ''} title="降低手动顺序优先级">下移</button>
        <button class="btn btn-sm btn-danger" data-del="${esc(p.id)}">${icon('trash', 13)} 删除</button>
      </div>
    </div>`;
  };

  const html = `
  <div class="filter-bar">
    ${filters.map(([k, label, n]) => `<button class="filter-chip ${providerFilter === k ? 'active' : ''}" data-filter="${k}">${label} <b>${n}</b></button>`).join('')}
    <span class="grow"></span>
    <button class="btn btn-sm" data-action="add-custom">${icon('plus', 14)} 添加自定义供应商</button>
  </div>
  <div class="providers-grid">${filtered.map(card).join('') || '<div class="empty"><strong>该分类下暂无供应商</strong></div>'}</div>
  <div class="small muted mt-16" style="line-height:1.7">
    数据来源：<a href="${esc(d.source)}" target="_blank" rel="noopener">羊毛switch · DeepSeek V4.1 Flash 免费供应商目录</a>（核实于 ${esc(d.generatedAt || '')}）。
    免费额度与注册要求可能随时变化，以各供应商官网为准。已接入的供应商按目录中的免费规则（每日/每周/一次性额度 + RPM/并发）自动适配：额度用尽会自动跳过并切换下一家，出错会按错误类型熔断冷却（鉴权 10 分钟、限流 5 秒–5 分钟、额度类到次日 00:00、5xx/网络 15 秒起指数退避），冷却结束自动半开探测恢复，也可点「立即恢复」。
  </div>`;

  const refresh = () => ctx.rerender();

  return {
    title: '供应商', sub: `${list.length} 家供应商 · ${count('connected')} 家已接入 · ${d.providerStrategy === 'manual' ? '按列表顺序路由' : '智能优先路由'}`,
    actionsHtml: `<button class="btn btn-sm" data-action="refresh">${icon('refresh', 14)} 刷新</button>`,
    html,
    mount(view, actions) {
      actions.querySelector('[data-action="refresh"]').onclick = refresh;
      view.querySelectorAll('[data-filter]').forEach((b) => { b.onclick = () => { providerFilter = b.dataset.filter; refresh(); }; });
      view.querySelector('[data-action="add-custom"]').onclick = () => openCustomModal(refresh);

      view.querySelectorAll('[data-edit]').forEach((button) => {
        button.onclick = () => openCustomModal(refresh, list.find((p) => p.id === button.dataset.edit));
      });
      const moves = [...view.querySelectorAll('[data-move]:not(:disabled)')];
      for (const button of moves) {
        button.onclick = async () => {
          moves.forEach((move) => { move.disabled = true; });
          try {
            await apiPost(`/api/providers/${encodeURIComponent(button.dataset.move)}/move`, {
              targetId: button.dataset.target, before: button.dataset.before === 'true',
            });
            refresh();
          } catch (error) {
            toast(error.message, 'err');
            moves.forEach((move) => { move.disabled = false; });
          }
        };
      }
      view.querySelectorAll('[data-key]').forEach((b) => { b.onclick = () => openKeyModal(list.find((p) => p.id === b.dataset.key), refresh); });
      view.querySelectorAll('[data-test]').forEach((b) => {
        b.onclick = async () => {
          const old = b.innerHTML; b.disabled = true; b.innerHTML = `<span class="spin" style="border-color:rgba(255,255,255,.2);border-top-color:#a5b4fc"></span> 测试中`;
          try {
            const r = await apiPost(`/api/providers/${b.dataset.test}/test`);
            const t = r.test;
            // 卡片头部常驻显示测试结果与响应时长
            const card = b.closest('[data-prov-id]');
            const slot = card?.querySelector('[data-result]');
            if (slot) {
              slot.innerHTML = t.ok
                ? `<span class="lat-badge lat-ok" title="响应时长 · ${esc(t.message || '')}">${fmtMs(t.latencyMs)}</span>`
                : `<span class="lat-badge lat-fail" title="${esc(t.message || '')}">${esc(t.message || '失败')}</span>`;
            }
            // 同时更新卡片内健康信息里的耗时
            const lat = card?.querySelector('[data-latency]');
            if (lat && t.latencyMs != null) lat.textContent = fmtMs(t.latencyMs);
            toast(t.ok ? `连接成功 · ${t.message} · ${fmtMs(t.latencyMs)}` : `测试失败：${t.message}`, t.ok ? 'ok' : 'err', 4200);
            b.disabled = false; b.innerHTML = old;
          } catch (e) {
            toast(e.message, 'err');
            b.disabled = false; b.innerHTML = old;
          }
        };
      });
      setupProviderDrag(view, refresh);
      view.querySelectorAll('[data-restore]').forEach((b) => {
        b.onclick = async () => {
          try { await apiPost('/api/routing/clear', { providerId: b.dataset.restore }); toast('已恢复该供应商的路由状态', 'ok'); refresh(); } catch (e) { toast(e.message, 'err'); }
        };
      });
      view.querySelectorAll('[data-del]').forEach((b) => {
        b.onclick = () => {
          const p = list.find((x) => x.id === b.dataset.del);
          openModal({
            title: '删除供应商', sub: `确定删除「${esc(p?.name || '')}」吗？其密钥与配置会一并移除。`,
            footer: `<button class="btn" data-close>取消</button><button class="btn btn-danger" id="confirm-del">确认删除</button>`,
            onMount(modal) {
              modal.querySelector('#confirm-del').onclick = async () => {
                try { await apiDel(`/api/providers/${b.dataset.del}`); closeModal(); toast('已删除', 'ok'); refresh(); } catch (e) { toast(e.message, 'err'); }
              };
            },
          });
        };
      });
      view.querySelectorAll('[data-toggle]').forEach((el) => {
        el.onchange = async () => {
          try { await apiPut(`/api/providers/${el.dataset.toggle}`, { enabled: el.checked, test: false }); toast(el.checked ? '已启用' : '已停用', 'ok', 1600); refresh(); }
          catch (e) { toast(e.message, 'err'); el.checked = !el.checked; }
        };
      });
    },
  };
}

function openKeyModal(p, onDone) {
  if (!p) return;
  const where = p.keyUrl || p.registerUrl || p.homepage || '';
  const body = `
    <div class="prov-quota mb-12"><b>${esc(p.quotaShort || '')}</b><div class="small muted" style="margin-top:3px;color:#a9bcd6">${esc(p.quota || '')}</div></div>
    <label class="field"><span>API Key</span>
      <input class="input mono" type="password" id="km-key" placeholder="粘贴 ${esc(p.name)} 的 API Key" autocomplete="off" spellcheck="false">
      <div class="help">密钥只保存在本机 <code class="mono">data/runtime.json</code>（权限 600），不会上传到任何第三方。${where ? `获取地址：<a href="${esc(where)}" target="_blank" rel="noopener">${esc(where)} ↗</a>` : ''}</div>
    </label>
    <label class="field"><span>接口地址 Base URL</span>
      <input class="input mono" id="km-base" value="${esc(p.baseUrl || '')}" spellcheck="false">
      <div class="help">OpenAI 兼容地址，默认使用目录中的地址；若官方调整可在此覆盖。</div>
    </label>`;
  const footer = `${p.connected ? `<button class="btn btn-danger" id="km-remove">${icon('trash', 14)} 移除密钥</button><span class="grow"></span>` : ''}
    <button class="btn" data-close>取消</button><button class="btn btn-primary" id="km-save">${icon('check', 14)} 保存并测试</button>`;
  openModal({
    title: p.connected ? `更换 ${p.name} 的密钥` : `接入 ${p.name}`, sub: `${p.vendor || ''} · ${p.region || ''}`, body, footer,
    onMount(modal) {
      const input = modal.querySelector('#km-key');
      const base = modal.querySelector('#km-base');
      setTimeout(() => input.focus(), 60);
      modal.querySelector('#km-save').onclick = async (e) => {
        const btn = e.currentTarget;
        const apiKey = input.value.trim();
        if (!apiKey) { toast('请先粘贴 API Key', 'err'); input.focus(); return; }
        btn.disabled = true; btn.innerHTML = `<span class="spin"></span> 保存并测试中…`;
        try {
          const r = await apiPut(`/api/providers/${p.id}`, { apiKey, baseUrl: base.value.trim(), test: true });
          closeModal();
          if (r.test?.ok) toast(`${p.name} 接入成功 · ${r.test.message} · ${fmtMs(r.test.latencyMs)}`, 'ok', 4500);
          else toast(`密钥已保存，但连接测试未通过：${r.test?.message || '未知错误'}`, 'err', 5000);
          onDone?.();
        } catch (err) { toast(err.message, 'err'); btn.disabled = false; btn.innerHTML = `${icon('check', 14)} 保存并测试`; }
      };
      const rm = modal.querySelector('#km-remove');
      if (rm) rm.onclick = async () => {
        try { await apiPut(`/api/providers/${p.id}`, { clearKey: true, test: false }); closeModal(); toast(`已移除 ${p.name} 的密钥`, 'ok'); onDone?.(); }
        catch (err) { toast(err.message, 'err'); }
      };
    },
  });
}

function openCustomModal(onDone, provider = null) {
  const fields = [
    ['name', '显示名称', 'text', '例如：我的 SiliconFlow'],
    ['baseUrl', 'Base URL', 'url', 'https://api.example.com/v1'],
    ['apiKey', 'API Key', 'password', provider ? '留空保留当前密钥' : 'sk-...'],
    ['vendor', '厂商', 'text', ''],
    ['region', '地区', 'text', ''],
    ['homepage', '官网', 'url', ''],
    ['registerUrl', '注册或控制台地址', 'url', ''],
    ['keyUrl', '密钥获取地址', 'url', ''],
    ['docsUrl', '文档地址', 'url', ''],
    ['quotaShort', '额度标题', 'text', '例如：每日 100 次免费调用'],
    ['quota', '额度说明', 'text', ''],
    ['notes', '备注', 'text', ''],
  ];
  const modelMappings = (provider?.models || []).map((model) => {
    const canonical = model.canonical || model.id;
    return canonical === model.id ? model.id : `${model.id} = ${canonical}`;
  }).join('\n');
  const guard = provider?.quotaGuard || {};
  const body = `<div class="provider-edit-grid">${fields.map(([name, label, type, placeholder]) =>
    `<label class="field"><span>${label}</span><input class="input" type="${type}" name="${name}" value="${esc(name === 'apiKey' ? '' : provider?.[name] || '')}" placeholder="${esc(placeholder)}" autocomplete="off"></label>`
  ).join('')}</div>
    <label class="field"><span>模型映射</span>
      <textarea class="textarea mono" name="models" rows="5" placeholder="DeepSeek-V4.1-Flash = deepseek-v4.1-flash" spellcheck="false">${esc(modelMappings)}</textarea>
      <div class="help">每行填写“供应商模型 ID = 网关统一模型名”。名称相同时只填一个。使用同一网关模型名的供应商可自动互相回退。</div>
    </label>
    ${provider ? `<div class="provider-edit-grid">
      <label class="field"><span>每日 Tokens 上限</span><input class="input" type="number" name="dailyTokens" min="0" step="1" placeholder="按目录配置" value="${esc(guard.dailyTokens ?? '')}"></label>
      <label class="field"><span>每日美元上限</span><input class="input" type="number" name="dailyUsd" min="0" step="any" placeholder="按目录配置" value="${esc(guard.dailyUsd ?? '')}"></label>
    </div><div class="help mb-12">留空采用目录配置，填 0 关闭对应的本地额度保护。</div>` : ''}
    <label class="row"><input type="checkbox" name="free" ${(provider?.free ?? true) ? 'checked' : ''}> 提供免费额度</label>`;
  openModal({
    title: provider ? `编辑 ${provider.name}` : '添加自定义供应商', wide: true, body,
    footer: `<button class="btn" data-close>取消</button><button class="btn btn-primary" id="cm-save">${provider ? '保存' : '添加并测试'}</button>`,
    onMount(modal) {
      modal.querySelector('#cm-save').onclick = async (event) => {
        const btn = event.currentTarget;
        const payload = Object.fromEntries(fields.map(([name]) => [name, modal.querySelector(`[name="${name}"]`).value.trim()]));
        payload.models = modal.querySelector('[name="models"]').value.trim();
        payload.free = modal.querySelector('[name="free"]').checked;
        if (!payload.name || !payload.baseUrl || (!provider && (!payload.apiKey || !payload.models))) {
          toast(provider ? '请填写名称和 Base URL' : '请填写名称、Base URL、API Key 和模型', 'err');
          return;
        }
        if (!payload.apiKey) delete payload.apiKey;
        if (provider) {
          const quotaGuard = {};
          for (const name of ['dailyTokens', 'dailyUsd']) {
            const input = modal.querySelector(`[name="${name}"]`);
            if (!input.reportValidity()) return;
            if (input.value !== '') quotaGuard[name] = input.valueAsNumber;
          }
          payload.quotaGuard = Object.keys(quotaGuard).length
            ? { ...quotaGuard, ...(guard.model ? { model: guard.model } : {}) }
            : null;
        }
        btn.disabled = true;
        try {
          const result = provider
            ? await apiPut(`/api/providers/${encodeURIComponent(provider.id)}`, { ...payload, test: !!payload.apiKey || payload.baseUrl !== provider.baseUrl })
            : await apiPost('/api/providers', payload);
          closeModal();
          if (result.test && !result.test.ok) toast(`已保存，连接测试未通过：${result.test.message}`, 'err', 4500);
          else toast(provider ? '供应商已更新' : '供应商已添加', 'ok');
          onDone?.();
        } catch (error) {
          toast(error.message, 'err');
          btn.disabled = false;
        }
      };
    },
  });
}

// ============================== 模型 ==============================
export async function models(ctx) {
  const d = await apiGet('/api/models');
  const tm = d.targetModel;
  const providerById = Object.fromEntries(d.providers.map((p) => [p.id, p]));
  const rows = d.models.map((m) => {
    const conn = m.providers.filter((p) => p.connected).length;
    const isTarget = tm && m.canonical === tm.canonical;
    return `<tr>
      <td><div class="row" style="gap:7px;flex-wrap:wrap"><b>${esc(m.name)}</b>${isTarget ? '<span class="badge badge-violet">目录主角</span>' : ''}${m.preview ? '<span class="badge badge-amber">Preview</span>' : ''}</div>
        <div class="mono tiny muted">${esc(m.canonical)}</div></td>
      <td>${m.modality === 'image' ? '<span class="badge badge-blue">图像</span>' : m.modality === 'embedding' ? '<span class="badge badge-amber">向量</span>' : m.modality === 'decision' ? '<span class="badge badge-slate">决策路由</span>' : '<span class="badge badge-slate">文本</span>'}</td>
      <td class="mono small">${m.context ? fmtCompact(m.context) : '—'}</td>
      <td class="mono small">${m.pricing.input != null ? `${fmtPrice(m.pricing.input)} / ${fmtPrice(m.pricing.output)}` : '—'}</td>
      <td>${m.free ? '<span class="badge badge-free">免费</span>' : '<span class="badge badge-slate">付费</span>'}</td>
      <td>${m.available ? `<span class="badge badge-green">${conn} 家可用</span>` : `<span class="badge badge-slate">未接入</span>`} <span class="tiny muted">共 ${m.providers.length} 家</span></td>
      <td class="nowrap">
        ${m.available && m.modality === 'text' ? `<a class="btn btn-sm btn-primary" href="#/chat?model=${encodeURIComponent(m.canonical)}">${icon('chat', 13)} 对话</a>` : ''}
        <button class="btn btn-sm" data-detail="${esc(m.canonical)}">供应商</button>
      </td>
    </tr>`;
  }).join('');

  const html = `
  ${tm ? `<div class="card hero-banner">
    <div class="hero-icon">${icon('sparkles', 24)}</div>
    <div class="grow">
      <div class="hero-title">${esc(tm.name)} <span class="badge badge-free">免费可用</span><span class="badge badge-slate">${esc(tm.vendor)}</span></div>
      <div class="hero-desc">${esc(tm.description || '')}</div>
      <div class="tag-row">${(tm.tags || []).map((t) => `<span class="chip">${esc(t)}</span>`).join('')}<span class="chip">上下文 ${fmtCompact(tm.context)} tokens</span><span class="chip">最大输出 ${fmtCompact(tm.maxOutput)} tokens</span><span class="chip">上线 ${esc(tm.released || '—')}</span></div>
    </div>
    <div style="text-align:right;flex:none">
      <div class="small muted">已接入供应商</div>
      <div style="font-size:26px;font-weight:700;line-height:1.2">${d.providers.filter((p) => p.connected).length}<span class="muted" style="font-size:14px;font-weight:500"> / ${d.providers.length}</span></div>
      <a class="btn btn-sm btn-primary mt-8" href="#/chat">${icon('chat', 13)} 立即对话</a>
    </div>
  </div>` : ''}
  <div class="card">
    <div class="card-h"><h3>${icon('box', 16)} 模型目录</h3><span class="hint">同一 canonical 模型可被多家供应商提供，网关按路由策略自动选择</span></div>
    <div class="card-b" style="padding:8px 8px 6px"><div class="table-wrap"><table class="table">
      <thead><tr><th>模型</th><th>类型</th><th>上下文</th><th>价格 / 百万 tokens（输入 / 输出）</th><th>免费</th><th>状态</th><th>操作</th></tr></thead>
      <tbody>${rows}</tbody></table></div></div>
  </div>
  <div class="small muted mt-12">价格为上游公开标价（美元 / 每百万 tokens），仅供参考；免费模型按各供应商额度规则计量。同一 canonical 模型可由多家供应商提供（如 deepseek-v4.1-flash 同时有 AMD Radeon Cloud 与 Inferaft），网关按优先级与额度自动选择。</div>`;

  return {
    title: '模型', sub: `${d.models.length} 个模型 · ${d.models.filter((m) => m.available).length} 个当前可用`,
    actionsHtml: `<button class="btn btn-sm" data-action="refresh">${icon('refresh', 14)} 刷新</button>`, html,
    mount(view, actions, c) {
      actions.querySelector('[data-action="refresh"]').onclick = () => c.rerender();
      view.querySelectorAll('[data-detail]').forEach((b) => {
        b.onclick = () => {
          const m = d.models.find((x) => x.canonical === b.dataset.detail);
          const rowsHtml = m.providers.map((p) => {
            const pv = providerById[p.providerId] || {};
            const st = p.connected ? 'connected' : (pv.connected ? 'offline' : 'manual');
            return `<tr>
              <td><b>${esc(p.providerName)}</b> <span class="tiny muted">${esc(pv.region || '')}</span></td>
              <td><code class="mono tiny">${esc(p.modelId)}</code></td>
              <td>${p.free ? '<span class="badge badge-free">免费</span>' : '<span class="badge badge-slate">付费</span>'}</td>
              <td>${p.connected ? '<span class="badge badge-green">已接入</span>' : pv.connected ? '<span class="badge badge-amber">已停用</span>' : '<span class="badge badge-slate">未接入</span>'}</td>
            </tr>`;
          }).join('');
          openModal({
            title: `${m.name} · 供应商`, sub: `${m.providers.length} 家供应商提供此模型，${m.providers.filter((p) => p.connected).length} 家已接入`, wide: true,
            body: `<div class="table-wrap"><table class="table"><thead><tr><th>供应商</th><th>原始模型名</th><th>免费</th><th>状态</th></tr></thead><tbody>${rowsHtml}</tbody></table></div>
              <div class="small muted mt-12">未接入的供应商可前往「供应商」页填写密钥；被标记为人机验证拦截的平台需人工在浏览器中完成注册。</div>`,
            footer: `<button class="btn" data-close>关闭</button>`,
          });
        };
      });
    },
  };
}

// ============================== 用量 ==============================
export async function usage(ctx) {
  const d = await apiGet('/api/usage?days=14');
  const t = d.today.total;
  const modelRows = Object.entries(d.today.byModel || {}).sort((a, b) => b[1].tokens - a[1].tokens);
  const provRows = Object.entries(d.today.byProvider || {}).sort((a, b) => b[1].tokens - a[1].tokens);
  const table = (entries, label) => entries.length ? `<div class="table-wrap"><table class="table">
    <thead><tr><th>${label}</th><th class="num">请求</th><th class="num">输入</th><th class="num">输出</th><th class="num">合计</th><th class="num">成本</th><th class="num">平均耗时</th></tr></thead>
    <tbody>${entries.map(([k, v]) => `<tr><td class="mono small">${esc(k)}</td><td class="num">${fmtInt(v.requests)}</td><td class="num">${fmtCompact(v.prompt)}</td><td class="num">${fmtCompact(v.completion)}</td><td class="num">${fmtCompact(v.tokens)}</td><td class="num">${v.costUsd ? '$' + Number(v.costUsd).toFixed(5) : '—'}</td><td class="num">${v.requests ? fmtMs(v.latencyMs / v.requests) : '—'}</td></tr>`).join('')}</tbody></table></div>` : `<div class="empty"><strong>今日暂无数据</strong>发起一次对话后这里会显示统计</div>`;

  const html = `
  <div class="stats-grid">
    <div class="card stat-card"><div class="stat-top"><span>今日请求</span><span class="stat-icon">${icon('activity', 16)}</span></div><div class="stat-value">${fmtInt(t.requests)}</div><div class="stat-foot">成功 ${fmtInt(t.ok)} · 失败 ${fmtInt(t.errors)}</div></div>
    <div class="card stat-card"><div class="stat-top"><span>今日 Token</span><span class="stat-icon cyan">${icon('zap', 16)}</span></div><div class="stat-value">${fmtCompact(t.tokens)}</div><div class="stat-foot">输入 ${fmtCompact(t.prompt)} · 输出 ${fmtCompact(t.completion)}</div></div>
    <div class="card stat-card"><div class="stat-top"><span>近 14 天 Token</span><span class="stat-icon green">${icon('chart', 16)}</span></div><div class="stat-value">${fmtCompact(d.totals.tokens)}</div><div class="stat-foot">${fmtInt(d.totals.requests)} 次请求</div></div>
    <div class="card stat-card"><div class="stat-top"><span>今日平均耗时</span><span class="stat-icon amber">${icon('clock', 16)}</span></div><div class="stat-value">${t.requests ? fmtMs(t.latencyMs / t.requests) : '—'}</div><div class="stat-foot">${t.ttftCount ? `平均首字 ${fmtMs(t.ttftMs / t.ttftCount)}` : '暂无流式数据'}</div></div>
  </div>
  <div class="card mt-16">
    <div class="card-h"><h3>${icon('gift', 16)} 免费额度保护</h3><span class="hint">${(d.quotas || []).length} 个额度池 · 达到上限自动跳过该供应商</span></div>
    <div class="card-b">
      ${(d.quotas || []).map((q2) => {
        const isUsd = q2.kind === 'usd';
        const usedTxt = isUsd ? `$${Number(q2.used || 0).toFixed(4)}` : fmtInt(q2.used);
        const adaptive = !!q2.adaptive || q2.limit == null;
        const limitTxt = adaptive ? '按量计费（余额制）' : (isUsd ? `$${Number(q2.limit).toFixed(2)}` : fmtInt(q2.limit));
        const remainTxt = adaptive ? '按上游信号自动熔断' : (isUsd ? `$${Number(q2.remaining || 0).toFixed(4)}` : fmtInt(q2.remaining));
        const pct = adaptive ? 0 : Math.max(q2.percent || 0, q2.used > 0 ? 0.5 : 0);
        return `<div style="margin-bottom:16px">
          <div class="row-between" style="margin-bottom:2px"><b>${esc(q2.name)}</b><span class="small muted mono">${esc(q2.model)}${isUsd && q2.upstreamRemainingUsd != null ? ` · 上游剩余 $${Number(q2.upstreamRemainingUsd).toFixed(4)}` : ''}</span></div>
          <div class="quota-meta"><span>${adaptive ? '今日已用' : '今日已用'} <b style="color:#fff">${usedTxt}</b> / ${limitTxt}${adaptive ? '' : `（${q2.percent}%）`}</span><span>${adaptive ? remainTxt : `剩余 ${remainTxt}`}</span></div>
          ${adaptive ? '' : `<div class="progress ${q2.percent > 80 ? 'warn' : ''}"><i style="width:${pct}%"></i></div>`}
          <div class="small muted mt-8">${esc(q2.note || '')}</div>
        </div>`;
      }).join('')}
    </div>
  </div>
  <div class="card mt-16">
    <div class="card-h"><h3>${icon('chart', 16)} 近 14 天用量</h3><div class="row small muted"><span><span class="dot" style="background:#818cf8;box-shadow:none;display:inline-block;vertical-align:middle"></span> Tokens</span><span><span class="dot" style="background:#fbbf24;box-shadow:none;display:inline-block;vertical-align:middle"></span> 请求数</span></div></div>
    <div class="card-b">${svgChart(d.series)}</div>
  </div>
  <div class="dash-grid">
    <div class="card"><div class="card-h"><h3>${icon('box', 16)} 按模型（今日）</h3></div><div class="card-b" style="padding:8px 8px 6px">${table(modelRows, '模型')}</div></div>
    <div class="card"><div class="card-h"><h3>${icon('server', 16)} 按供应商（今日）</h3></div><div class="card-b" style="padding:8px 8px 6px">${table(provRows, '供应商')}</div></div>
  </div>`;

  return { title: '用量', sub: '按天、按模型、按供应商统计 token 与请求', actionsHtml: `<button class="btn btn-sm" data-action="refresh">${icon('refresh', 14)} 刷新</button>`, html, mount(view, actions, c) { actions.querySelector('[data-action="refresh"]').onclick = () => c.rerender(); } };
}

// ============================== 请求日志 ==============================
export async function logs(ctx) {
  const d = await apiGet('/api/logs?limit=120');
  const rows = d.logs.map((l) => {
    const att = l.attempts?.length ? `<div class="tiny muted" style="margin-top:2px">${l.attempts.map((a) => `${esc(a.provider)} ${a.status || 'ERR'}`).join(' → ')} → ${esc(l.provider)}</div>` : '';
    return `<tr>
      <td class="mono small muted nowrap">${fmtDateTime(l.ts)}</td>
      <td class="nowrap"><div class="mono small">${esc(l.model || '—')}</div>${l.canonical && l.canonical !== l.model ? `<div class="tiny muted">${esc(l.canonical)}</div>` : ''}</td>
      <td>${l.ok ? `<span class="badge badge-green">${esc(l.provider)}</span>` : `<span class="badge badge-rose">${esc(l.provider || '失败')}</span>`}${att}</td>
      <td>${l.ok ? '<span class="green">✓ 成功</span>' : `<span class="rose" title="${esc(l.error || '')}">✕ ${esc((l.error || '失败').slice(0, 46))}</span>`}${l.estimated ? ' <span class="badge badge-slate" title="上游未返回 usage，由网关估算">估算</span>' : ''}</td>
      <td class="num">${fmtInt(l.prompt)}</td><td class="num">${fmtInt(l.completion)}</td><td class="num"><b>${fmtInt(l.total)}</b></td>
      <td class="num">${l.costUsd ? '$' + Number(l.costUsd).toFixed(5) : '—'}</td>
      <td class="num">${fmtMs(l.latencyMs)}</td><td class="num">${l.ttftMs != null ? fmtMs(l.ttftMs) : '—'}</td>
      <td>${l.stream ? '<span class="badge badge-blue">流式</span>' : '<span class="badge badge-slate">普通</span>'}</td>
      <td class="small muted nowrap">${esc(l.keyName || '—')}</td>
    </tr>`;
  }).join('');

  const html = `<div class="card">
    <div class="card-h"><h3>${icon('activity', 16)} 请求日志</h3><span class="hint">最近 ${d.logs.length} 条 · 仅记录元数据，不保存对话内容</span></div>
    <div class="card-b" style="padding:8px 8px 6px">
      ${d.logs.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>时间</th><th>模型</th><th>供应商 / 回退链</th><th>状态</th><th class="num">输入</th><th class="num">输出</th><th class="num">合计</th><th class="num">成本</th><th class="num">耗时</th><th class="num">首字</th><th>模式</th><th>来源</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="empty"><strong>暂无请求日志</strong>通过网页对话或 /v1 网关发起请求后，这里会记录每次调用</div>'}
    </div>
  </div>`;

  return {
    title: '请求日志', sub: '每次调用的模型、供应商、回退链、token 与耗时',
    actionsHtml: `<label class="row small muted" style="gap:6px;cursor:pointer"><input type="checkbox" id="auto-refresh"> 自动刷新</label><button class="btn btn-sm" data-action="refresh">${icon('refresh', 14)} 刷新</button><button class="btn btn-sm btn-danger" data-action="clear">${icon('trash', 14)} 清空日志</button>`,
    html,
    mount(view, actions, c) {
      actions.querySelector('[data-action="refresh"]').onclick = () => c.rerender();
      actions.querySelector('[data-action="clear"]').onclick = async () => {
        try { await apiPost('/api/logs/clear'); toast('日志已清空', 'ok'); c.rerender(); } catch (e) { toast(e.message, 'err'); }
      };
      const cb = actions.querySelector('#auto-refresh');
      let timer = null;
      const start = () => { stop(); timer = setInterval(() => { if (!document.querySelector('#modal-root .modal-backdrop')) c.rerender(true); }, 5000); };
      const stop = () => { if (timer) { clearInterval(timer); timer = null; } };
      cb.onchange = () => { cb.checked ? start() : stop(); };
      ctx.onCleanup(stop);
    },
  };
}

// ============================== 接入文档 ==============================
export async function docs(ctx) {
  const [ov, k, mres] = await Promise.all([apiGet('/api/overview'), apiGet('/api/keys/default'), apiGet('/api/models')]);
  const base = ov.app.baseUrl;
  const key = k.key || 'sk-hub-…';
  const b = base.replace(/\/v1$/, '');
  const allModels = mres.models || [];
  const textModels = allModels.filter((m) => m.modality !== 'image' && m.modality !== 'embedding' && m.modality !== 'decision');
  const freeModels = textModels.filter((m) => m.free);
  const paidModels = textModels.filter((m) => !m.free);
  const otherModels = allModels.filter((m) => !textModels.includes(m));
  const modelChips = (list) => list.map((m) => `<button class="model-chip" data-copy-model="${esc(m.canonical)}" title="点击复制模型 id：${esc(m.name || m.canonical)}">${esc(m.canonical)}</button>`).join('');
  const defaultModel = freeModels[0]?.canonical || 'deepseek-v4.1-flash';
  const aiPrompt = `你正在接入本机的 FreeHub 聚合网关（OpenAI 兼容，可自动路由多供应商并回退）。请按以下信息配置：

接口地址（Base URL）：${base}
网关密钥（API Key）：${key}
推荐模型 id：${defaultModel}（日常默认，免费）；或 auto（自动路由，推荐用于对话类客户端）
可用模型：
- 免费：${freeModels.map((m) => m.canonical).join('、') || '无'}
- 付费（需上游订阅或充值）：${paidModels.map((m) => m.canonical).join('、') || '无'}
思考档位（reasoning_effort 字段）：auto（默认） / none（关闭） / minimal / low / medium / high / xhigh / max，实际生效值见响应头 X-Hub-Reasoning-Applied
接口：
- GET ${base}/models —— 列出模型
- POST ${base}/chat/completions —— OpenAI 兼容对话（Authorization: Bearer ${key}）
- POST ${base}/messages —— Anthropic Messages 兼容（x-api-key: ${key}）
流式输出：请求体传 stream: true 返回 SSE。请帮我把以上配置写进当前客户端/代码，并给出最小可运行的调用示例。`;
  const samples = {
    curl: `curl ${base}/chat/completions \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "你好，介绍一下你自己"}],
    "stream": false
  }'

# 流式输出：把 "stream" 改为 true，即可收到 SSE（data: {...}）`,
    python: `# pip install openai
from openai import OpenAI

client = OpenAI(
    base_url="${base}",
    api_key="${key}",
)

resp = client.chat.completions.create(
    model="deepseek-v4.1-flash",   # 或 "auto" 自动路由
    messages=[{"role": "user", "content": "你好"}],
)
print(resp.choices[0].message.content)
# 推理过程（若模型返回）：resp.choices[0].message.reasoning_content`,
    node: `// npm install openai
import OpenAI from 'openai';

const client = new OpenAI({ baseURL: '${base}', apiKey: '${key}' });

const resp = await client.chat.completions.create({
  model: 'auto',
  messages: [{ role: 'user', content: '你好' }],
});
console.log(resp.choices[0].message.content);`,
    anthropic: `curl ${base}/messages \\
  -H "x-api-key: ${key}" \\
  -H "anthropic-version: 2023-06-01" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "deepseek-v4.1-flash",
    "max_tokens": 512,
    "messages": [{"role": "user", "content": "你好"}]
  }'`,
    clients: `# Cline / Roo Code / Kilo Code（VS Code）
API Provider:  OpenAI Compatible
Base URL:      ${base}
API Key:       ${key}
Model ID:      deepseek-v4.1-flash

# Cherry Studio / Chatbox / NextChat / LobeChat
模型提供方:     OpenAI
API 地址:      ${base}
API 密钥:      ${key}
模型名称:      deepseek-v4.1-flash

# Open WebUI
设置 → 连接 → OpenAI API
URL:           ${base}
Key:           ${key}`,
  };
  const tabBtns = [['curl', 'cURL'], ['python', 'Python'], ['node', 'Node.js'], ['anthropic', 'Anthropic Messages'], ['clients', '客户端配置']];
  const feat = (ic, t, d) => `<div class="doc-feat"><span class="doc-feat-ic">${icon(ic, 15)}</span><div class="grow"><div class="doc-feat-t">${t}</div><div class="doc-feat-d">${d}</div></div></div>`;
  const html = `
  <div class="card hero-banner docs-hero">
    <div class="hero-icon">${icon('book', 24)}</div>
    <div class="grow">
      <div class="hero-title">接入文档 <span class="badge badge-free">OpenAI 兼容</span><span class="badge badge-blue">Anthropic Messages</span></div>
      <div class="hero-desc">把 FreeHub 当作 OpenAI 兼容端点，接入任何客户端或代码。示例中已填入你的网关密钥，复制即可运行；额度用尽时网关会自动切换供应商。</div>
      <div class="tag-row">
        <span class="chip">${icon('globe', 12)} Base URL 已填入示例</span>
        <span class="chip">${icon('zap', 12)} SSE 流式输出</span>
        <span class="chip">${icon('sliders', 12)} reasoning_effort 思考档位</span>
        <span class="chip">${icon('refresh', 12)} 额度 / 出错自动回退</span>
      </div>
    </div>
  </div>

  <div class="docs-steps">
    <div class="card doc-step"><span class="doc-step-num">1</span><div><div class="doc-step-t">${icon('key', 13)} 复制接入凭证</div><div class="doc-step-d">右侧「网关信息」卡片里复制 Base URL 和网关密钥，示例已预填。</div></div></div>
    <div class="card doc-step"><span class="doc-step-num">2</span><div><div class="doc-step-t">${icon('terminal', 13)} 选择示例语言</div><div class="doc-step-d">按客户端选 cURL / Python / Node.js / Anthropic，或查「客户端配置」。</div></div></div>
    <div class="card doc-step"><span class="doc-step-num">3</span><div><div class="doc-step-t">${icon('chat', 13)} 填入客户端即可</div><div class="doc-step-d">Cline、Cherry Studio、Open WebUI 等只需填 Base URL、密钥、模型 id。</div></div></div>
  </div>

  <div class="docs-grid docs-grid-top">
    <div class="docs-col">
      <div class="card">
        <div class="card-h"><h3>${icon('zap', 16)} 网关信息</h3><span class="hint">OpenAI 兼容 · 本机服务</span></div>
        <div class="card-b">
          <div class="kv">
            <dt>Base URL</dt><dd><div class="copy-field"><code>${esc(base)}</code><button class="btn btn-sm btn-ghost" data-copy="${esc(base)}">${icon('copy', 14)}</button></div></dd>
            <dt>网关密钥</dt><dd><div class="copy-field"><code id="doc-key" data-key="${esc(key)}">${esc(key)}</code><button class="btn btn-sm btn-ghost" id="toggle-key" title="显示/隐藏">${icon('eyeOff', 14)}</button><button class="btn btn-sm btn-ghost" data-copy="${esc(key)}">${icon('copy', 14)}</button></div></dd>
          </div>
          <div class="small muted docs-note" style="line-height:1.7">网关监听在本机回环地址，不需要也不应该暴露到公网。密钥可在「设置」中新建或吊销；本机免密调用（curl 127.0.0.1）同样可用，但推荐始终携带密钥。</div>
        </div>
      </div>
      <div class="card">
        <div class="card-h"><h3>${icon('server', 16)} 接口端点</h3><span class="hint">前缀 ${esc(base)}</span></div>
        <div class="card-b">
          <div class="ep-list">
            <div class="ep-row"><span class="ep-method">GET</span><code>/v1/models</code><span class="small muted">模型列表（含 auto）</span></div>
            <div class="ep-row"><span class="ep-method post">POST</span><code>/v1/chat/completions</code><span class="small muted">OpenAI 兼容对话</span></div>
            <div class="ep-row"><span class="ep-method post">POST</span><code>/v1/messages</code><span class="small muted">Anthropic Messages 兼容</span></div>
          </div>
          <div class="small muted ep-note" style="line-height:1.75">
            认证头：<code class="mono">Authorization: Bearer &lt;密钥&gt;</code>，或 Anthropic 风格 <code class="mono">x-api-key</code>；本机调用可免密。<br>
            流式：请求体带 <code class="mono">stream: true</code> 返回 SSE；推理档位使用 <code class="mono">reasoning_effort</code>，实际生效值见响应头 <code class="mono">X-Hub-Reasoning-Applied</code>。
          </div>
        </div>
      </div>
    </div>
    <div class="card">
      <div class="card-h"><h3>${icon('shield', 16)} 网关行为</h3><span class="hint">自动路由 · 限流回退 · 额度保护</span></div>
      <div class="card-b">
        <div class="doc-feat-grid">
          ${feat('layers', '<span class="mono">auto</span> 自动路由', '按候选链自动选模型与供应商；指定 canonical id 时选已接入且提供该模型的供应商。')}
          ${feat('shield', '按免费规则自动适配', '每个供应商配置结构化额度规则（tokens / 美元 / 请求数窗口、RPM 与并发），网关实时累计并在上限时跳过。')}
          ${feat('refresh', '额度用完自动换供应商', '跳过额度已用尽的供应商切到下一家；全部不可用时返回 429 并列出每家原因与重置时间。')}
          ${feat('alert', '出错自动轮换（熔断器）', '401 熔断 10 分钟、429 冷却、额度类标记至次日、5xx 指数退避；冷却结束半开探测自动恢复。')}
          ${feat('zap', '繁忙即切换', 'Inferaft 免费通道返回 <span class="mono">429 free_daily_busy</span> 时立即切换下一候选，无其它候选才原地退避重试。')}
          ${feat('sliders', '并发与限速', '按供应商维护并发信号量与每分钟启动次数（AMD 4 并发 / 60 RPM，Inferaft 8 并发 / 600 RPM）。')}
          ${feat('chart', '用量账本', '按天聚合请求数、token、耗时、首字延迟，保留最近 60 天与 500 条请求日志，不保存正文。')}
          ${feat('sparkles', '思考档位', '统一 <span class="mono">reasoning_effort</span>：auto / none / minimal / low / medium / high / xhigh / max，实际生效值见响应头 <span class="mono">X-Hub-Reasoning-Applied</span>。')}
        </div>
      </div>
    </div>
  </div>

  <div class="card mt-16">
    <div class="card-b" style="padding-bottom:14px">
      <div class="code-win">
        <div class="code-win-h">
          <span class="code-dots"><i></i><i></i><i></i></span>
          <span class="code-win-lang" id="code-lang">curl</span>
          <span class="hint">示例中已填入你的网关密钥，可直接复制运行</span>
          <button class="btn btn-sm btn-ghost code-copy" id="copy-sample" style="margin-left:auto">${icon('copy', 13)} 复制当前示例</button>
        </div>
        <div class="code-win-b">
          <div class="tabs" id="doc-tabs" style="margin-bottom:0">${tabBtns.map(([k2, label], i) => `<button class="tab ${i === 0 ? 'active' : ''}" data-tab="${k2}">${label}</button>`).join('')}</div>
          <div class="code-panels">
          ${tabBtns.map(([k2], i) => `<div class="code-panel" data-panel="${k2}" style="${i === 0 ? '' : 'display:none'}"><pre class="code">${esc(samples[k2])}</pre></div>`).join('')}
          </div>
        </div>
      </div>
    </div>
  </div>

  <div class="docs-grid mt-16">
    <div class="card">
      <div class="card-h"><h3>${icon('alert', 16)} 错误码</h3></div>
      <div class="card-b" style="padding:8px 8px 6px"><table class="table error-table">
        <thead><tr><th>code</th><th>HTTP</th><th>含义与处理</th></tr></thead>
        <tbody>
          <tr><td>invalid_api_key</td><td>401</td><td>网关密钥缺失或错误，检查 Authorization 请求头</td></tr>
          <tr><td>invalid_body</td><td>400</td><td>请求体缺少 messages 或格式不对</td></tr>
          <tr><td>model_not_found</td><td>404</td><td>模型名不存在或该模型所属供应商未接入</td></tr>
          <tr><td>provider_not_connected</td><td>400</td><td>provider/model 指定的供应商未填写密钥</td></tr>
          <tr><td>subscription_required</td><td>402</td><td>上游要求订阅或余额（如 Inferaft 非免费模型），换用免费模型或充值</td></tr>
          <tr><td>quota_exhausted</td><td>429</td><td>该供应商今日免费额度已用完，网关已跳过并尝试下一家</td></tr>
          <tr><td>hub_concurrency_limit</td><td>429</td><td>本地并发已满，稍后重试</td></tr>
          <tr><td>all_failed / upstream_error</td><td>502</td><td>所有候选供应商均失败，响应体 attempts 列出每次尝试</td></tr>
        </tbody></table></div>
    </div>
    <div class="card">
      <div class="card-h"><h3>${icon('sparkles', 16)} 一键复制给 AI 接入</h3><span class="hint">交给 Claude Code / Cursor / ChatGPT 等 AI 自动配置</span></div>
      <div class="card-b">
        <div class="small muted" style="line-height:1.75;margin-bottom:12px">复制一段包含接口地址、网关密钥、可用模型、思考档位与调用方式（含协议、端点、错误提示）的完整说明，粘贴给任意 AI 编码助手即可自动完成接入。</div>
        <button class="btn btn-primary ai-copy-btn" id="copy-ai">${icon('copy', 15)} 一键复制给 AI 接入</button>
        <details class="ai-prompt-preview mt-12">
          <summary class="small muted" style="cursor:pointer">查看将复制的内容</summary>
          <pre class="code mt-8" style="white-space:pre-wrap;word-break:break-word">${esc(aiPrompt)}</pre>
        </details>
      </div>
    </div>
  </div>

  <div class="card mt-16">
    <div class="card-h"><h3>${icon('box', 16)} 可用模型 id</h3>
      <div class="row" style="gap:10px">
        <input class="input doc-model-filter" id="model-filter" placeholder="过滤模型 id…" style="width:180px;padding:6px 11px;font-size:12.5px">
        <span class="hint">共 ${allModels.length} 个 · 点击 id 可复制</span>
      </div></div>
    <div class="card-b">
      <div class="model-group" data-model-group="free">
        <div class="model-group-h"><span class="badge badge-free">免费</span><span class="small muted">${freeModels.length} 个文本模型 · 当前网关可直接使用</span></div>
        <div class="model-chip-list">${modelChips(freeModels) || '<span class="small muted">暂无</span>'}</div>
      </div>
      <div class="model-group mt-12" data-model-group="paid">
        <div class="model-group-h"><span class="badge badge-slate">付费</span><span class="small muted">${paidModels.length} 个文本模型 · 需上游订阅或充值后可用</span></div>
        <div class="model-chip-list">${modelChips(paidModels) || '<span class="small muted">暂无</span>'}</div>
      </div>
      ${otherModels.length ? `<div class="model-group mt-12" data-model-group="other">
        <div class="model-group-h"><span class="badge badge-slate">其他</span><span class="small muted">${otherModels.length} 个 · 图像 / 向量 / 决策路由</span></div>
        <div class="model-chip-list">${modelChips(otherModels)}</div>
      </div>` : ''}
      <div class="small muted mt-12" style="line-height:1.7"><span class="model-chip" data-copy-model="auto" title="点击复制模型 id：auto">auto</span> 为自动路由，按供应商优先级与额度自动选择与回退。括号外为统一模型 id（canonical）；完整清单也可随时请求 <code class="mono">GET ${esc(base)}/models</code> 获取。</div>
    </div>
  </div>`;

  return {
    title: '接入文档', sub: '把 FreeHub 当作 OpenAI 兼容端点，接入任何客户端或代码',
    actionsHtml: `<a class="btn btn-sm btn-primary" href="#/chat">${icon('chat', 14)} 打开对话</a>`, html,
    mount(view) {
      const tabs = view.querySelector('#doc-tabs');
      const langEl = view.querySelector('#code-lang');
      const activePanel = () => [...view.querySelectorAll('[data-panel]')].find((p) => p.style.display !== 'none')?.querySelector('pre');
      tabs.addEventListener('click', (e) => {
        const t = e.target.closest('[data-tab]'); if (!t) return;
        tabs.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
        view.querySelectorAll('[data-panel]').forEach((p) => { p.style.display = p.dataset.panel === t.dataset.tab ? '' : 'none'; });
        const label = tabBtns.find(([k2]) => k2 === t.dataset.tab)?.[1] || t.dataset.tab;
        if (langEl) langEl.textContent = label;
      });
      view.querySelector('#copy-sample')?.addEventListener('click', (e) => {
        const pre = activePanel();
        if (!pre) return;
        copyText(pre.textContent, '示例代码已复制');
        const btn = e.currentTarget; const old = btn.innerHTML;
        btn.innerHTML = `${icon('check', 13)} 已复制`;
        setTimeout(() => { btn.innerHTML = old; }, 1600);
      });
      const keyEl = view.querySelector('#doc-key');
      const toggle = view.querySelector('#toggle-key');
      let shown = true;
      const render = () => { keyEl.textContent = shown ? keyEl.dataset.key : keyEl.dataset.key.replace(/^(sk-hub-.{4}).*(.{4})$/, '$1••••••••••••$2'); toggle.innerHTML = shown ? icon('eyeOff', 14) : icon('eye', 14); };
      toggle.onclick = () => { shown = !shown; render(); };
      view.querySelector('#copy-ai')?.addEventListener('click', (e) => {
        copyText(aiPrompt, '已复制 AI 接入配置，粘贴给 AI 即可完成接入');
        const btn = e.currentTarget; const old = btn.innerHTML;
        btn.innerHTML = `${icon('check', 15)} 已复制`;
        setTimeout(() => { btn.innerHTML = old; }, 1600);
      });
      view.querySelectorAll('[data-copy-model]').forEach((c) => {
        c.onclick = () => copyText(c.dataset.copyModel, `已复制模型 id：${c.dataset.copyModel}`);
      });
      const filter = view.querySelector('#model-filter');
      filter?.addEventListener('input', () => {
        const q = filter.value.trim().toLowerCase();
        view.querySelectorAll('[data-model-group]').forEach((g) => {
          let visible = 0;
          g.querySelectorAll('[data-copy-model]').forEach((c) => {
            const hit = !q || c.dataset.copyModel.toLowerCase().includes(q) || (c.title || '').toLowerCase().includes(q);
            c.style.display = hit ? '' : 'none';
            if (hit) visible++;
          });
          g.style.display = visible ? '' : 'none';
        });
      });
    },
  };
}

// ============================== 设置 ==============================
export async function settings(ctx) {
  const [s, k] = await Promise.all([apiGet('/api/settings'), apiGet('/api/keys')]);
  const keysRows = k.keys.map((x) => `<tr>
    <td><b>${esc(x.name)}</b></td><td class="mono small">${esc(x.masked)}</td><td class="small muted">${timeAgo(x.createdAt)}</td><td class="small muted">${x.lastUsedAt ? timeAgo(x.lastUsedAt) : '从未'}</td><td class="num">${fmtInt(x.requests || 0)}</td>
    <td class="nowrap">${k.keys.length > 1 ? `<button class="btn btn-sm btn-danger" data-delkey="${esc(x.id)}">${icon('trash', 13)}</button>` : '<span class="tiny muted">默认密钥不可删</span>'}</td></tr>`).join('');
  const chain = (s.settings.autoChain || []);
  const guard = s.quotaGuards.inferaft || { model: 'deepseek-v4.1-flash', dailyTokens: s.env.inferaftDailyFreeTokens };
  const guardAmd = s.quotaGuards['amd-radeon'] || { model: 'DeepSeek-V4.1-Flash', dailyUsd: 5 };
  const opts = s.autoChainOptions || [];

  const html = `
  <div class="docs-grid settings-grid">
    <div class="card">
      <div class="card-h"><h3>${icon('key', 16)} 网关密钥</h3><button class="btn btn-sm btn-primary" id="new-key">${icon('plus', 13)} 新建密钥</button></div>
      <div class="card-b" style="padding:8px 8px 6px"><div class="table-wrap"><table class="table">
        <thead><tr><th>名称</th><th>密钥</th><th>创建</th><th>最近使用</th><th class="num">请求</th><th></th></tr></thead>
        <tbody>${keysRows}</tbody></table></div>
        <div class="small muted" style="padding:8px 12px 10px">客户端（Cline、Cherry Studio、脚本）用这些密钥调用 <code class="mono">/v1</code> 接口。新建的密钥明文只在创建时显示一次。</div>
      </div>
    </div>
    <div class="card">
      <div class="card-h"><h3>${icon('sliders', 16)} 路由与回退</h3><button class="btn btn-sm btn-primary" id="save-settings">${icon('check', 13)} 保存设置</button></div>
      <div class="card-b">
        <label class="field"><span>供应商选择策略</span>
          <select class="select" id="provider-strategy">
            <option value="speed" ${s.settings.providerStrategy !== 'manual' ? 'selected' : ''}>智能优先（默认）</option>
            <option value="manual" ${s.settings.providerStrategy === 'manual' ? 'selected' : ''}>按供应商列表顺序</option>
          </select>
          <div class="help">综合近期成功率、限流频率、剩余额度、并发限制和实际响应速度自动选择线路。流式比较首字，非流式比较整次响应。</div>
        </label>
        <label class="field"><span>auto 模型候选链（按顺序尝试）</span>
          <div id="chain-list" class="row wrap" style="gap:7px;margin-bottom:8px">${chain.length ? chain.map((c, i) => `<span class="chip mono" style="padding:5px 9px">${esc(c)}<button class="btn-icon" data-up="${i}" title="上移" style="background:none;border:none;color:var(--text-3);cursor:pointer;padding:0 0 0 4px">↑</button><button class="btn-icon" data-down="${i}" title="下移" style="background:none;border:none;color:var(--text-3);cursor:pointer;padding:0 0 0 2px">↓</button><button class="btn-icon" data-rm="${i}" title="移除" style="background:none;border:none;color:var(--rose);cursor:pointer;padding:0 0 0 2px">×</button></span>`).join('') : '<span class="small muted">（空，将默认使用 deepseek-v4.1-flash）</span>'}</div>
          <div class="row"><select class="select" id="chain-add" style="max-width:340px"><option value="">选择要加入候选链的模型…</option>${opts.filter((o) => !chain.includes(o.canonical)).map((o) => `<option value="${esc(o.canonical)}">${esc(o.name)}（${esc(o.canonical)}）${o.available ? '' : ' · 未接入'}</option>`).join('')}</select><button class="btn btn-sm" id="chain-add-btn">${icon('plus', 13)} 添加</button></div>
          <div class="help">请求 model 为 <code class="mono">auto</code> 时，按此顺序在所有已接入该模型的供应商间路由与回退。</div>
        </label>
        <label class="field"><span>最大尝试供应商数</span><input class="input" type="number" id="max-attempts" min="1" max="10" value="${Number(s.settings.maxAttempts || 10)}" style="max-width:160px"><div class="help">一次请求最多尝试几家供应商（含回退），默认 10。</div></label>
      </div>
    </div>
  </div>

  <div class="docs-grid settings-grid mt-16">
    <div class="card">
      <div class="card-h"><h3>${icon('shield', 16)} 免费额度保护</h3><span class="hint">达到上限自动跳过该供应商并回退</span></div>
      <div class="card-b">
        <label class="field"><span>AMD Radeon Cloud · 每日美元额度（上游限流 $5/日）</span><input class="input mono" type="number" id="guard-usd" min="0" step="0.5" value="${Number(guardAmd.dailyUsd || 0)}" style="max-width:220px"><div class="help">按上游响应头 x-ratelimit-limit-user-daily-usd 计；达到阈值后 auto 路由自动改用 Inferaft。</div></label>
        <label class="field"><span>Inferaft · 每日免费 token 上限</span><input class="input mono" type="number" id="guard-limit" min="0" step="100000" value="${Number(guard.dailyTokens || 0)}" style="max-width:220px"><div class="help">免费档 deepseek-v4.1-flash 每天 5,000,000 tokens；设为 0 表示不限制。</div></label>
        <button class="btn btn-sm btn-primary" id="save-guard">${icon('check', 13)} 保存额度保护</button>
      </div>
    </div>
    <div class="card">
      <div class="card-h"><h3>${icon('server', 16)} 数据与运行信息</h3></div>
      <div class="card-b">
        <div class="kv">
          <dt>监听地址</dt><dd class="mono small">http://${esc(s.env.host)}:${esc(String(s.env.port))}</dd>
          <dt>供应商密钥</dt><dd class="mono small">data/runtime.json（权限 600，仅本机）</dd>
          <dt>用量账本</dt><dd class="mono small">data/usage.json（按天聚合，保留 60 天）</dd>
          <dt>供应商目录</dt><dd class="mono small">data/catalog.json（27 家：羊毛switch 目录 21 家 + 用户提供的 6 家）</dd>
        </div>
        <div class="row mt-12" style="gap:8px;flex-wrap:wrap">
          <a class="btn btn-sm" href="/api/usage?days=30" target="_blank" rel="noopener">${icon('download', 13)} 导出用量 JSON</a>
          <button class="btn btn-sm btn-danger" id="clear-logs">${icon('trash', 13)} 清空请求日志</button>
        </div>
      </div>
    </div>
  </div>`;

  let chainState = [...chain];

  return {
    title: '设置', sub: '网关密钥、自动路由候选链、额度保护与数据',
    actionsHtml: '', html,
    mount(view, actions, c) {
      const redraw = () => c.rerender();
      // 新建密钥
      view.querySelector('#new-key').onclick = () => {
        openModal({
          title: '新建网关密钥', sub: '给不同客户端分配独立密钥，便于统计与吊销',
          body: `<label class="field"><span>密钥名称</span><input class="input" id="nk-name" placeholder="例如：Cline / 笔记本脚本" maxlength="40" value=""></label>`,
          footer: `<button class="btn" data-close>取消</button><button class="btn btn-primary" id="nk-create">${icon('plus', 14)} 创建</button>`,
          onMount(modal) {
            const inp = modal.querySelector('#nk-name'); setTimeout(() => inp.focus(), 50);
            modal.querySelector('#nk-create').onclick = async () => {
              try {
                const r = await apiPost('/api/keys', { name: inp.value.trim() || '新密钥' });
                closeModal();
                await redraw();
                openModal({
                  title: '密钥已创建', sub: '请立即复制保存，关闭后不再显示完整密钥',
                  body: `<div class="copy-field"><code style="white-space:normal;word-break:break-all">${esc(r.key.key)}</code><button class="btn btn-sm btn-primary" data-copy="${esc(r.key.key)}">${icon('copy', 14)} 复制</button></div><div class="small muted mt-12">名称：${esc(r.key.name)}</div>`,
                  footer: `<button class="btn btn-primary" data-close>我已保存</button>`,
                });
              } catch (e) { toast(e.message, 'err'); }
            };
          },
        });
      };
      // 删除密钥
      view.querySelectorAll('[data-delkey]').forEach((b) => {
        b.onclick = async () => { try { await apiDel(`/api/keys/${b.dataset.delkey}`); toast('已删除密钥', 'ok'); redraw(); } catch (e) { toast(e.message, 'err'); } };
      });
      // 候选链编辑
      const listEl = view.querySelector('#chain-list');
      const rerenderChain = () => {
        listEl.innerHTML = chainState.length ? chainState.map((c, i) => `<span class="chip mono" style="padding:5px 9px">${esc(c)}<button class="btn-icon" data-up="${i}" title="上移" style="background:none;border:none;color:var(--text-3);cursor:pointer;padding:0 0 0 4px">↑</button><button class="btn-icon" data-down="${i}" title="下移" style="background:none;border:none;color:var(--text-3);cursor:pointer;padding:0 0 0 2px">↓</button><button class="btn-icon" data-rm="${i}" title="移除" style="background:none;border:none;color:var(--rose);cursor:pointer;padding:0 0 0 2px">×</button></span>`).join('') : '<span class="small muted">（空，将默认使用 deepseek-v4.1-flash）</span>';
        listEl.querySelectorAll('[data-up]').forEach((b) => { b.onclick = () => { const i = +b.dataset.up; if (i > 0) { [chainState[i - 1], chainState[i]] = [chainState[i], chainState[i - 1]]; rerenderChain(); } }; });
        listEl.querySelectorAll('[data-down]').forEach((b) => { b.onclick = () => { const i = +b.dataset.down; if (i < chainState.length - 1) { [chainState[i + 1], chainState[i]] = [chainState[i], chainState[i + 1]]; rerenderChain(); } }; });
        listEl.querySelectorAll('[data-rm]').forEach((b) => { b.onclick = () => { chainState.splice(+b.dataset.rm, 1); rerenderChain(); }; });
      };
      rerenderChain();
      view.querySelector('#chain-add-btn').onclick = () => {
        const sel = view.querySelector('#chain-add'); const v = sel.value; if (!v) return;
        if (!chainState.includes(v)) chainState.push(v); sel.value = ''; rerenderChain();
      };
      view.querySelector('#save-settings').onclick = async () => {
        try {
          await apiPut('/api/settings', { autoChain: chainState, providerStrategy: view.querySelector('#provider-strategy').value, maxAttempts: Number(view.querySelector('#max-attempts').value) || 10 });
          toast('设置已保存', 'ok'); redraw();
        } catch (e) { toast(e.message, 'err'); }
      };
      view.querySelector('#save-guard').onclick = async () => {
        try {
          await apiPut('/api/providers/amd-radeon', { quotaGuard: { model: guardAmd.model || 'DeepSeek-V4.1-Flash', dailyUsd: Number(view.querySelector('#guard-usd').value) || 0 }, test: false });
          await apiPut('/api/providers/inferaft', { quotaGuard: { model: guard.model || 'deepseek-v4.1-flash', dailyTokens: Number(view.querySelector('#guard-limit').value) || 0 }, test: false });
          toast('额度保护已保存', 'ok'); redraw();
        } catch (e) { toast(e.message, 'err'); }
      };
      view.querySelector('#clear-logs').onclick = async () => {
        try { await apiPost('/api/logs/clear'); toast('请求日志已清空', 'ok'); } catch (e) { toast(e.message, 'err'); }
      };
    },
  };
}
