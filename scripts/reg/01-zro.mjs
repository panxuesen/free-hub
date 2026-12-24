import { launch, UA, sleep } from './lib.mjs';
import fs from 'fs';
const b = await launch();
const ctx = await b.newContext({ userAgent: UA, viewport: { width: 1366, height: 900 }, locale: 'en-US' });
const page = await ctx.newPage();
const logs = [];
page.on('console', m => { if (m.type() === 'error') logs.push('console:' + m.text().slice(0, 200)); });
await page.goto('https://zro.moonmath.ai/sign-up', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => logs.push('goto:' + e.message));
await sleep(6000);
await page.screenshot({ path: 'shots/zro-1.png', fullPage: false });
const info = await page.evaluate(() => ({
  url: location.href, title: document.title,
  inputs: [...document.querySelectorAll('input')].map(i => ({ type: i.type, name: i.name, id: i.id, ph: i.placeholder, auto: i.autocomplete })),
  buttons: [...document.querySelectorAll('button')].map(x => x.innerText.trim()).filter(Boolean).slice(0, 15),
  text: document.body.innerText.slice(0, 800)
}));
console.log(JSON.stringify(info, null, 1));
console.log('logs', logs.slice(0, 10));
await b.close();
