import { launch, UA, sleep, gotoRetry } from './lib.mjs';
import fs from 'fs';
const mb = JSON.parse(fs.readFileSync('.secrets/mailbox.json', 'utf8'));
const b = await launch();
const ctx = await b.newContext({ userAgent: UA, viewport: { width: 1366, height: 900 }, locale: 'en-US' });
const page = await ctx.newPage();
await gotoRetry(page, 'https://app.fireworks.ai/signup');
await sleep(4000);
console.log('url', page.url());
await page.locator('input[name="email"]').fill(mb.email);
await page.getByRole('button', { name: 'Next', exact: true }).click();
await sleep(6000);
await page.screenshot({ path: 'shots/fw-1.png' });
console.log('url', page.url());
const info = await page.evaluate(() => ({
  text: document.body.innerText.replace(/\n+/g, ' | ').slice(0, 600),
  inputs: [...document.querySelectorAll('input')].map(i => i.type + ':' + (i.name || i.id) + ':' + (i.placeholder || '')),
  buttons: [...document.querySelectorAll('button')].map(x => x.innerText.trim()).filter(Boolean).slice(0, 12)
}));
console.log(JSON.stringify(info, null, 1));
await ctx.storageState({ path: '.secrets/fw-state.json' });
await b.close();
