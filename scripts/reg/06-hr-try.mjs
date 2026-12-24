import { launch, UA, sleep } from './lib.mjs';
const b = await launch();
const ctx = await b.newContext({ userAgent: UA, viewport: { width: 1366, height: 900 }, locale: 'en-US' });
const page = await ctx.newPage();
await page.goto('https://hackrouter.ai/sign-in', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => console.log('goto', e.message));
await sleep(5000);
await page.locator('input[name="email"]').fill('dt5zdrwmnk1@ruutukf.com').catch(e => console.log('fill err', e.message));
await sleep(2500);
const ts1 = await page.evaluate(() => ((document.querySelector('input[name="cf-turnstile-response"]') || {}).value || '').slice(0, 10));
console.log('ts before click:', ts1);
await page.getByRole('button', { name: /Email me a code/i }).click().catch(e => console.log('click err', e.message));
for (let i = 0; i < 4; i++) {
  await sleep(4000);
  const s = await page.evaluate(() => ({
    ts: ((document.querySelector('input[name="cf-turnstile-response"]') || {}).value || '').slice(0, 10),
    inputs: [...document.querySelectorAll('input')].map(i => i.type + ':' + (i.name || i.id)),
    txt: document.body.innerText.replace(/\n+/g, ' | ').slice(0, 420)
  }));
  console.log(i, JSON.stringify(s));
}
await page.screenshot({ path: 'shots/hr-2.png' });
await b.close();
