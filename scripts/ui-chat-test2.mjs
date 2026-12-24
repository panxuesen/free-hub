import { launch, UA, sleep } from './reg/lib.mjs';
const base = 'http://127.0.0.1:8790';
const b = await launch();
const ctx = await b.newContext({ userAgent: UA, viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
const page = await ctx.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 200)); });
page.on('pageerror', (e) => errors.push('pageerror: ' + (e.message || '').slice(0, 200)));
await page.goto(`${base}/#/chat`, { waitUntil: 'domcontentloaded' });
await sleep(1200);
await page.fill('#chat-input', '请用 Markdown 输出：一个二级标题「快速排序」、一个 3 项的有序列表说明步骤、一个 Python 代码块（实现快速排序），最后给一个 2 列 2 行的复杂度表格。尽量简短。');
await page.keyboard.press('Enter');
const t0 = Date.now(); let sawStop = false;
for (let i = 0; i < 300; i++) {
  await sleep(500);
  const stop = await page.evaluate(() => document.querySelector('#send-btn')?.classList.contains('stop'));
  if (stop) sawStop = true;
  if (sawStop && !stop) break;
}
console.log('finished in', Math.round((Date.now() - t0) / 1000) + 's', 'sawStop=', sawStop);
await sleep(500);
// 展开思考过程
const hasDetails = await page.evaluate(() => { const d = document.querySelector('.msg.assistant .reasoning'); if (d) { d.open = true; return true; } return false; });
console.log('reasoning details:', hasDetails);
await sleep(300);
await page.screenshot({ path: 'shots/ui-chat-markdown.png' });
const info = await page.evaluate(() => {
  const last = [...document.querySelectorAll('.msg.assistant')].pop();
  return {
    mdHtmlLen: last?.querySelector('.md')?.innerHTML.length,
    hasCodeBlock: !!last?.querySelector('.md .code-block'),
    hasTable: !!last?.querySelector('.md table'),
    hasList: !!last?.querySelector('.md ol, .md ul'),
    reasoningLen: (last?.querySelector('.r-body')?.textContent || '').length,
    meta: last?.querySelector('.msg-meta')?.innerText.replace(/\n/g, ' '),
    error: last?.querySelector('.badge-rose')?.innerText || null,
  };
});
console.log(JSON.stringify(info));
// 滚动到底部截图
await page.evaluate(() => { const m = document.querySelector('#messages'); m.scrollTop = m.scrollHeight; });
await sleep(400);
await page.screenshot({ path: 'shots/ui-chat-markdown2.png' });
console.log('ERRORS:', errors.length ? errors : 'none');
await b.close();
