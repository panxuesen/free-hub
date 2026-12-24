// 收件箱工具: node scripts/mail.mjs [--full] [--id=<mail_id>] [--watch=<秒>]
import fs from 'fs';
const mb = JSON.parse(fs.readFileSync(new URL('../.secrets/mailbox.json', import.meta.url)));
const args = process.argv.slice(2);
const full = args.includes('--full');
const idArg = (args.find(a => a.startsWith('--id=')) || '').split('=')[1];
const watch = Number((args.find(a => a.startsWith('--watch=')) || '').split('=')[1] || 0);
const q = `email=${encodeURIComponent(mb.email)}&epin=${encodeURIComponent(mb.epin)}`;
const strip = (h) => (h || '').replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();

async function getMail(id) {
  const r = await fetch(`${mb.api}/mails/${id}?${q}`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  return r.json();
}
async function listMails() {
  const r = await fetch(`${mb.api}/mails?${q}&first_id=0`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  const j = await r.json();
  return j.mail_list || [];
}
if (idArg) {
  const m = await getMail(idArg);
  console.log('FROM:', m.from, '| SUBJ:', m.subject, '| DATE:', m.date);
  console.log('TEXT:', strip(m.text || m.html).slice(0, 3000));
  if (full) console.log('HTML:', (m.html || '').slice(0, 6000));
  process.exit(0);
}
const t0 = Date.now();
for (;;) {
  const list = await listMails();
  console.log(`[${new Date().toLocaleTimeString()}] inbox ${mb.email} count=${list.length}`);
  for (const m of list) {
    console.log(`  #${m.mail_id} | ${m.from_mail || m.from} | ${m.subject} | ${m.date} | new=${m.is_new}`);
  }
  if (full) {
    for (const m of list.slice(0, 3)) {
      const d = await getMail(m.mail_id);
      console.log(`  --- #${m.mail_id} ${m.subject}\n  ${strip(d.text || d.html).slice(0, 1200)}`);
      const links = [...(d.html || '').matchAll(/href="([^"]+)"/g)].map(x => x[1]).filter(u => !u.startsWith('mailto'));
      if (links.length) console.log('  LINKS:', [...new Set(links)].slice(0, 6).join('  '));
    }
  }
  if (!watch || Date.now() - t0 > watch * 1000) break;
  await new Promise(r => setTimeout(r, 5000));
}
