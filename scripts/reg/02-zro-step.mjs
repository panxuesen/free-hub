import { launch, UA, sleep } from './lib.mjs';
import fs from 'fs';
const b = await launch();
const ctx = await b.newContext({ userAgent: UA, viewport: { width: 1366, height: 900 }, locale: 'en-US' });
const page = await ctx.newPage();
await page.goto('https://zro.moonmath.ai/sign-up', { waitUntil: 'domcontentloaded', timeout: 60000 });
await sleep(5000);
await page.fill('input[name="identifier"]', 'dt5zdrwmnk1@ruutukf.com').catch(async e => {
  await page.locator('input').first().fill('dt5zdrwmnk1@ruutukf.com');
});
await page.getByRole('button', { name: /Continue with email/i }).click().catch(e => console.log('click err', e.message));
await sleep(5000);
await page.screenshot({ path: 'shots/zro-2.png' });
const info = await page.evaluate(() => ({
  url: location.href,
  inputs: [...document.querySelectorAll('input')].map(i => ({ type: i.type, name: i.name, id: i.id, ph: i.placeholder })),
  buttons: [...document.querySelectorAll('button')].map(x => x.innerText.trim()).filter(Boolean).slice(0, 15),
  text: document.body.innerText.slice(0, 700),
  frames: [...document.querySelectorAll('iframe')].map(f => f.src.slice(0, 120))
}));
console.log(JSON.stringify(info, null, 1));
await b.close();
