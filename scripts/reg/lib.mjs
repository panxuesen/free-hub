import { createRequire } from 'module';
const require = createRequire('/Users/xuesenpan/Desktop/my-projects/doubao-relay/');
export const { chromium } = require('playwright');
export const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export async function launch() {
  return chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-blink-features=AutomationControlled'] });
}
export const sleep = (ms) => new Promise(r => setTimeout(r, ms));
export async function gotoRetry(page, url, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      return r;
    } catch (e) {
      console.log(`goto retry ${i + 1}: ${e.message.split('\n')[0]}`);
      await sleep(3000);
    }
  }
  throw new Error('goto failed: ' + url);
}
