// 轻量 Markdown 渲染器（先转义 HTML，防 XSS；支持代码块/表格/列表/引用/链接）
export function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function safeUrl(u) {
  const s = String(u || '').trim();
  return /^(https?:\/\/|mailto:)/i.test(s) ? s : '#';
}

function inline(text) {
  let s = esc(text);
  const codes = [];
  // 行内代码
  s = s.replace(/`([^`\n]+)`/g, (_, c) => {
    codes.push(`<code class="inline">${c}</code>`);
    return `\u0000IC${codes.length - 1}\u0000`;
  });
  // 裸链接（在生成其他标签前处理）
  s = s.replace(/(^|[\s(（])(https?:\/\/[^\s<)）]+)/g, (m, pre, url) => {
    const clean = url.replace(/[.,;:!?。，；]+$/, '');
    const tail = url.slice(clean.length);
    return `${pre}<a href="${safeUrl(clean)}" target="_blank" rel="noopener noreferrer">${clean}</a>${tail}`;
  });
  // 图片（降级为链接）
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, url) => `<a href="${safeUrl(url)}" target="_blank" rel="noopener noreferrer">${alt || '图片'}</a>`);
  // 链接
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => `<a href="${safeUrl(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`);
  // 粗体 / 斜体 / 删除线
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  // 恢复行内代码
  s = s.replace(/\u0000IC(\d+)\u0000/g, (_, i) => codes[Number(i)]);
  return s;
}

function codeBlockHtml(lang, code) {
  const l = esc((lang || '').trim() || 'text');
  return `<div class="code-block"><div class="code-head"><span>${l}</span><button class="code-copy" type="button">复制</button></div><pre><code>${esc(code.replace(/\n$/, ''))}</code></pre></div>`;
}

function isBlockStart(line) {
  return /^(#{1,6}\s|```|>\s?|([-*+]|\d+[.)])\s|\u0000CB\d+\u0000\s*$)/.test(line) || /^(-{3,}|\*{3,}|_{3,})\s*$/.test(line);
}

function parseTable(lines, start) {
  const header = lines[start];
  const sep = lines[start + 1];
  if (!sep || !/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(sep) && !/^\s*\|?\s*:?-{2,}:?\s*\|?\s*$/.test(sep)) return null;
  const splitRow = (r) => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  const heads = splitRow(header);
  const rows = [];
  let i = start + 2;
  while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
    rows.push(splitRow(lines[i]));
    i++;
  }
  let html = '<table><thead><tr>' + heads.map((h) => `<th>${inline(h)}</th>`).join('') + '</tr></thead><tbody>';
  for (const r of rows) {
    html += '<tr>' + heads.map((_, idx) => `<td>${inline(r[idx] || '')}</td>`).join('') + '</tr>';
  }
  html += '</tbody></table>';
  return { html, next: i };
}

export function renderMarkdown(src) {
  let text = String(src == null ? '' : src).replace(/\r\n?/g, '\n');
  if (!text.trim()) return '';

  // 1. 提取围栏代码块（含流式中未闭合的代码块）
  const blocks = [];
  text = text.replace(/```([\w+#.-]*)[ \t]*\n([\s\S]*?)```/g, (_, lang, code) => {
    blocks.push({ lang, code });
    return `\n\u0000CB${blocks.length - 1}\u0000\n`;
  });
  text = text.replace(/```([\w+#.-]*)[ \t]*\n([\s\S]*)$/, (m, lang, code) => {
    if (m.startsWith('\u0000CB')) return m;
    blocks.push({ lang, code });
    return `\n\u0000CB${blocks.length - 1}\u0000\n`;
  });

  const lines = text.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    // 代码块占位
    const cb = line.trim().match(/^\u0000CB(\d+)\u0000$/);
    if (cb) { out.push(codeBlockHtml(blocks[Number(cb[1])].lang, blocks[Number(cb[1])].code)); i++; continue; }

    // 标题
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { const lv = Math.min(4, h[1].length); out.push(`<h${lv}>${inline(h[2].replace(/\s+#+\s*$/, ''))}</h${lv}>`); i++; continue; }

    // 分隔线
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push('<hr>'); i++; continue; }

    // 引用
    if (/^>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^>\s?/, '')); i++; }
      out.push(`<blockquote>${renderMarkdown(buf.join('\n'))}</blockquote>`);
      continue;
    }

    // 表格
    if (line.includes('|')) {
      const t = parseTable(lines, i);
      if (t) { out.push(t.html); i = t.next; continue; }
    }

    // 列表
    const lm = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (lm) {
      const ordered = /\d/.test(lm[2]);
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
        if (m) { items.push({ indent: m[1].replace(/\t/g, '  ').length, text: m[3] }); i++; continue; }
        // 续行（非空且不是新块）
        if (lines[i].trim() && !isBlockStart(lines[i]) && items.length) { items[items.length - 1].text += '\n' + lines[i].trim(); i++; continue; }
        break;
      }
      // 支持一层缩进嵌套
      let html = ordered ? '<ol>' : '<ul>';
      let openSub = false;
      const baseIndent = items[0]?.indent ?? 0;
      for (const it of items) {
        const nested = it.indent >= baseIndent + 2;
        if (nested && !openSub) { html += ordered ? '<ul>' : '<ol>'; openSub = true; }
        if (!nested && openSub) { html += ordered ? '</ul>' : '</ol>'; openSub = false; }
        html += `<li>${inline(it.text).replace(/\n/g, '<br>')}</li>`;
      }
      if (openSub) html += ordered ? '</ul>' : '</ol>';
      html += ordered ? '</ol>' : '</ul>';
      out.push(html);
      continue;
    }

    // 段落
    const buf = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i]) && !/^\u0000CB\d+\u0000$/.test(lines[i].trim())) {
      if (lines[i].includes('|') && parseTable(lines, i)) break;
      buf.push(lines[i]);
      i++;
    }
    if (buf.length) out.push(`<p>${inline(buf.join('\n')).replace(/\n/g, '<br>')}</p>`);
    else { out.push(`<p>${inline(lines[i])}</p>`); i++; }
  }
  return out.join('\n');
}
