import { launch, UA, sleep } from './lib.mjs';
const b = await launch();
const ctx = await b.newContext({ userAgent: UA, viewport: { width: 1366, height: 900 }, locale: 'en-US' });
const page = await ctx.newPage();
await page.goto('https://tokenharbor.ai/login?mode=signup', { waitUntil: 'domcontentloaded', timeout: 60000 });
await sleep(5000);
const info = await page.evaluate(() => ({
  inputs: [...document.querySelectorAll('input, textarea, select')].map(i => ({ tag: i.tagName, type: i.type, name: i.name, id: i.id, ph: i.placeholder, req: i.required })),
  buttons: [...document.querySelectorAll('button')].map(x => x.innerText.trim()).filter(Boolean),
  forms: [...document.querySelectorAll('form')].map(f => ({ action: f.getAttribute('action'), method: f.method }))
}));
console.log(JSON.stringify(info, null, 1));
await b.close();
