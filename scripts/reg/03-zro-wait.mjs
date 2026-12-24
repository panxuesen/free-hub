import { launch, UA, sleep } from './lib.mjs';
const b = await launch();
const ctx = await b.newContext({ userAgent: UA, viewport: { width: 1366, height: 900 }, locale: 'en-US' });
const page = await ctx.newPage();
await page.goto('https://zro.moonmath.ai/sign-up', { waitUntil: 'domcontentloaded', timeout: 60000 });
await sleep(5000);
await page.locator('input[name="identifier"]').fill('dt5zdrwmnk1@ruutukf.com');
await page.getByRole('button', { name: /Continue with email/i }).click();
for (let i = 0; i < 6; i++) {
  await sleep(5000);
  const s = await page.evaluate(() => ({
    text: document.body.innerText.replace(/\n+/g, ' | ').slice(180, 620),
    inputs: [...document.querySelectorAll('input')].map(i => i.type + ':' + (i.name || i.id)),
    ts: (document.querySelector('input[name="cf-turnstile-response"]') || {}).value || '',
    err: [...document.querySelectorAll('[role="alert"], .cl-error, [data-error]')].map(e => e.innerText).join(' / ').slice(0, 200),
    iframes: [...document.querySelectorAll('iframe')].map(f => (f.src || '').slice(0, 90) + '|' + f.getBoundingClientRect().width + 'x' + f.getBoundingClientRect().height)
  }));
  console.log(i, JSON.stringify(s));
  if (s.inputs.some(x => /code|password|otp/i.test(x)) || s.err) break;
}
await page.screenshot({ path: 'shots/zro-3.png' });
await b.close();
