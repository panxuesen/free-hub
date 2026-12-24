import { launch, UA, sleep } from './reg/lib.mjs';
const base = 'http://127.0.0.1:8790';
const b = await launch();
const ctx = await b.newContext({ userAgent: UA, viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
const page = await ctx.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 200)); });
page.on('pageerror', (e) => errors.push('pageerror: ' + (e.message || '').slice(0, 200)));
const go = async (r, wait = 1600) => { await page.goto(`${base}/#/${r}`, { waitUntil: 'domcontentloaded' }); await sleep(wait); };

// 1) 总览 & 日志 & 用量 & 文档 & 设置 截图
for (const r of ['dashboard', 'logs', 'usage', 'docs', 'settings']) { await go(r); await page.screenshot({ path: `shots/ui2-${r}.png` }); }

// 2) 文档 tabs
await go('docs');
await page.click('[data-tab="python"]'); await sleep(300);
await page.screenshot({ path: 'shots/ui2-docs-python.png' });
await page.click('#toggle-key'); await sleep(200);
const masked = await page.evaluate(() => document.querySelector('#doc-key').textContent);
console.log('masked key:', masked);

// 3) 供应商：打开密钥弹窗 & 自定义供应商弹窗
await go('providers');
await page.click('[data-key="tokenharbor"]'); await sleep(500);
await page.screenshot({ path: 'shots/ui2-keymodal.png' });
await page.fill('#km-key', 'sk-test-dummy-key-1234567890');
// 不保存（避免污染），直接关闭
await page.keyboard.press('Escape'); await sleep(300);
await page.click('[data-action="add-custom"]'); await sleep(500);
await page.screenshot({ path: 'shots/ui2-custommodal.png' });
await page.keyboard.press('Escape'); await sleep(200);

// 4) 模型页：打开供应商详情弹窗
await go('models');
await page.click('[data-detail="deepseek-v4.1-flash"]'); await sleep(500);
await page.screenshot({ path: 'shots/ui2-modelmodal.png' });
await page.keyboard.press('Escape'); await sleep(200);

// 5) 设置页：新建密钥
await go('settings');
await page.click('#new-key'); await sleep(400);
await page.fill('#nk-name', 'Cline 测试');
await page.click('#nk-create'); await sleep(900);
await page.screenshot({ path: 'shots/ui2-newkey.png' });
const newKey = await page.evaluate(() => document.querySelector('.modal .copy-field code')?.textContent || '');
console.log('new key created:', newKey.slice(0, 12) + '…', 'len', newKey.length);
await page.click('.modal-f .btn-primary'); await sleep(400);
// 删除刚才创建的密钥（找到最后一行删除按钮）
const delCount = await page.evaluate(() => document.querySelectorAll('[data-delkey]').length);
console.log('del buttons:', delCount);
const lastDel = page.locator('[data-delkey]').last();
await lastDel.click(); await sleep(700);
const keysAfter = await page.evaluate(() => document.querySelectorAll('[data-delkey]').length);
console.log('after delete buttons:', keysAfter);
console.log('ERRORS:', errors.length ? errors : 'none');
await b.close();
