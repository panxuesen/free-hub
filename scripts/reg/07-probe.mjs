import { launch, UA, sleep } from './lib.mjs';
const b = await launch();
for (const [name, url] of [['tokenharbor', 'https://tokenharbor.ai/login?mode=signup'], ['electronhub', 'https://app.electronhub.ai'], ['novita', 'https://novita.ai/user/register']]) {
  const ctx = await b.newContext({ userAgent: UA, viewport: { width: 1366, height: 900 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const r = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(e => { console.log(name, 'goto err', e.message); return null; });
  await sleep(6000);
  const info = await page.evaluate(() => ({
    title: document.title,
    txt: document.body.innerText.replace(/\n+/g, ' | ').slice(0, 320),
    inputs: [...document.querySelectorAll('input')].map(i => i.type + ':' + (i.name || i.id || i.placeholder)).slice(0, 8),
    ts: !!document.querySelector('input[name="cf-turnstile-response"], [class*="turnstile"], script[src*="turnstile"], script[src*="challenges.cloudflare"]')
  }));
  console.log('==', name, 'status', r && r.status(), 'final', page.url());
  console.log(JSON.stringify(info));
  await page.screenshot({ path: `shots/probe-${name}.png` });
  await ctx.close();
}
await b.close();
