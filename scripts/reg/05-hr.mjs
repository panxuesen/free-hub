import { launch, UA, sleep } from './lib.mjs';
const b = await launch();
const ctx = await b.newContext({ userAgent: UA, viewport: { width: 1366, height: 900 }, locale: 'en-US' });
const page = await ctx.newPage();
const r = await page.goto('https://hackrouter.ai/sign-in', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => { console.log('goto err', e.message); return null; });
await sleep(6000);
console.log('status', r && r.status(), 'url', page.url());
await page.screenshot({ path: 'shots/hr-1.png' });
const info = await page.evaluate(() => ({
  title: document.title,
  text: document.body.innerText.replace(/\n+/g, ' | ').slice(0, 600),
  inputs: [...document.querySelectorAll('input')].map(i => i.type + ':' + (i.name || i.id)),
  buttons: [...document.querySelectorAll('button')].map(x => x.innerText.trim()).filter(Boolean).slice(0, 10),
  iframes: [...document.querySelectorAll('iframe')].map(f => (f.src || '').slice(0, 80))
}));
console.log(JSON.stringify(info, null, 1));
await b.close();
