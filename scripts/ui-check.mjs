// UI 冒烟测试：打开每个页面截图，收集控制台错误
import { launch, UA, sleep } from './reg/lib.mjs';
const base = 'http://127.0.0.1:8790';
const b = await launch();
const ctx = await b.newContext({ userAgent: UA, viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
const page = await ctx.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 300)); });
page.on('pageerror', (e) => errors.push('pageerror: ' + (e.message || '').slice(0, 300)));
const routes = process.argv.slice(2).length ? process.argv.slice(2) : ['chat', 'dashboard', 'providers', 'models', 'usage', 'logs', 'docs', 'settings'];
for (const r of routes) {
  await page.goto(`${base}/#/${r}`, { waitUntil: 'domcontentloaded' });
  await sleep(r === 'chat' ? 1500 : 1800);
  await page.screenshot({ path: `shots/ui-${r}.png`, fullPage: false });
  const info = await page.evaluate(() => ({ title: document.querySelector('#page-title')?.textContent, viewLen: document.querySelector('#view')?.innerHTML.length, h: document.querySelector('#view')?.scrollHeight }));
  console.log(r, JSON.stringify(info));
}
console.log('ERRORS:', errors.length ? errors : 'none');
await b.close();
