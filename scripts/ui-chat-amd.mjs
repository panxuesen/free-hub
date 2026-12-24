import { launch, UA, sleep } from './reg/lib.mjs';
const base = 'http://127.0.0.1:8790';
const b = await launch();
const ctx = await b.newContext({ userAgent: UA, viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
const page = await ctx.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 200)); });
page.on('pageerror', (e) => errors.push('pageerror: ' + (e.message || '').slice(0, 200)));
await page.goto(`${base}/#/chat`, { waitUntil: 'domcontentloaded' });
await sleep(1500);
await page.screenshot({ path: 'shots/ui-amd-chat-hero.png' });
// 打开模型菜单看分组
await page.click('#model-btn'); await sleep(900);
await page.screenshot({ path: 'shots/ui-amd-modelmenu.png' });
await page.keyboard.press('Escape'); await sleep(300);
// 开启思考
await page.click('#opt-thinking'); await sleep(200); // default -> on
const thLabel = await page.evaluate(() => document.querySelector('#opt-thinking').textContent);
console.log('thinking label:', thLabel);
await page.fill('#chat-input', '一句话解释：为什么 0.1 + 0.2 在浮点数里不等于 0.3？');
await page.keyboard.press('Enter');
const t0 = Date.now(); let sawStop = false;
for (let i = 0; i < 300; i++) {
  await sleep(500);
  const stop = await page.evaluate(() => document.querySelector('#send-btn')?.classList.contains('stop'));
  if (stop) sawStop = true;
  if (sawStop && !stop) break;
}
console.log('finished in', Math.round((Date.now() - t0) / 1000) + 's');
await sleep(500);
const info = await page.evaluate(() => {
  const last = [...document.querySelectorAll('.msg.assistant')].pop();
  return { content: last?.querySelector('.md')?.innerText.slice(0, 140), meta: last?.querySelector('.msg-meta')?.innerText.replace(/\n/g, ' '), hasReasoning: !!last?.querySelector('.reasoning'), error: last?.querySelector('.badge-rose')?.innerText || null };
});
console.log(JSON.stringify(info, null, 1));
await page.screenshot({ path: 'shots/ui-amd-chat-done.png' });
console.log('ERRORS:', errors.length ? errors : 'none');
await b.close();
