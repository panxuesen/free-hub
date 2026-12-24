import { chromium, UA, sleep } from './lib.mjs';
const b = await chromium.launch({ headless: false, args: ['--disable-blink-features=AutomationControlled', '--window-position=40,40'] });
const ctx = await b.newContext({ userAgent: UA, viewport: { width: 1280, height: 860 }, locale: 'en-US' });
const page = await ctx.newPage();
await page.goto('https://zro.moonmath.ai/sign-up', { waitUntil: 'domcontentloaded', timeout: 60000 });
await sleep(4000);
await page.locator('input[name="identifier"]').fill('dt5zdrwmnk1@ruutukf.com');
await page.getByRole('button', { name: /Continue with email/i }).click();
let ok = false;
for (let i = 0; i < 8; i++) {
  await sleep(4000);
  const s = await page.evaluate(() => ({
    inputs: [...document.querySelectorAll('input')].map(i => i.type + ':' + (i.name || i.id)),
    ts: ((document.querySelector('input[name="cf-turnstile-response"]') || {}).value || '').slice(0, 12),
    txt: document.body.innerText.replace(/\n+/g, ' | ').slice(150, 520)
  }));
  console.log(i, JSON.stringify(s));
  if (s.inputs.some(x => /code|password|otp/i.test(x)) || s.txt.includes('code') || s.txt.includes('password')) { ok = true; break; }
}
await page.screenshot({ path: 'shots/zro-4.png' });
console.log('advanced:', ok);
if (!ok) await b.close(); else { await ctx.storageState({ path: '.secrets/zro-state.json' }); await b.close(); }
