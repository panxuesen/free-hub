import { launch, UA, sleep } from './reg/lib.mjs';
const base = 'http://127.0.0.1:8790';
const b = await launch();
const ctx = await b.newContext({ userAgent: UA, viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
const page = await ctx.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 300)); });
page.on('pageerror', (e) => errors.push('pageerror: ' + (e.message || '').slice(0, 300)));
await page.goto(`${base}/#/chat`, { waitUntil: 'domcontentloaded' });
await sleep(1500);
// 打开模型菜单截图
await page.click('#model-btn');
await sleep(800);
await page.screenshot({ path: 'shots/ui-chat-modelmenu.png' });
await page.keyboard.press('Escape');
await page.click('body', { position: { x: 600, y: 80 } });
await sleep(300);
// 输入并发送
await page.fill('#chat-input', '用一句话解释什么是 HTTP 状态码 429，并举一个 API 限流的例子。');
await page.keyboard.press('Enter');
// 等待流式结束
const t0 = Date.now();
let sawStop = false;
for (let i = 0; i < 240; i++) {
  await sleep(500);
  const stop = await page.evaluate(() => document.querySelector('#send-btn')?.classList.contains('stop'));
  if (stop) sawStop = true;
  if (sawStop && !stop) break;
  if (i === 6) await page.screenshot({ path: 'shots/ui-chat-streaming.png' });
}
console.log('stream finished in', Math.round((Date.now() - t0) / 1000) + 's', 'sawStop=', sawStop);
await sleep(600);
await page.screenshot({ path: 'shots/ui-chat-done.png' });
const info = await page.evaluate(() => {
  const msgs = [...document.querySelectorAll('.msg')];
  const last = msgs[msgs.length - 1];
  return {
    msgCount: msgs.length,
    content: last?.querySelector('.md')?.innerText.slice(0, 200),
    reasoning: (last?.querySelector('.r-body')?.innerText || '').slice(0, 80),
    meta: last?.querySelector('.msg-meta')?.innerText,
    convItems: [...document.querySelectorAll('.conv-item .ct')].map((x) => x.innerText),
  };
});
console.log(JSON.stringify(info, null, 1));
// 刷新后检查持久化
await page.reload({ waitUntil: 'domcontentloaded' });
await sleep(1500);
const after = await page.evaluate(() => ({ msgCount: document.querySelectorAll('.msg').length, conv: document.querySelector('.conv-item .ct')?.innerText }));
console.log('after reload:', JSON.stringify(after));
console.log('ERRORS:', errors.length ? errors : 'none');
await b.close();
