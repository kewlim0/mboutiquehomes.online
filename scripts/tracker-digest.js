// Daily "Tracker 每日摘要": builds a short plain-text summary from the tracker tables and (with --send) emails it through the Resend API.
// Names, units, dates and amounts only; the one exception is the wa.me link on each Upcoming Listing follow-up (it carries the owner's number, on purpose). No passports or account numbers.
// Settings come from the env file (DB_*) plus RESEND_API_KEY / DIGEST_TO (kept only on the server, never in git).
// Usage: node scripts/tracker-digest.js          (print only)      node scripts/tracker-digest.js --send
require('dotenv').config(process.env.ENV_FILE ? { path: process.env.ENV_FILE } : undefined);
const pool = require('../server/db');

const SUBJECT = 'Tracker 每日摘要';
const SOON_DAYS = 7;       // follow-ups and tenancy ends within this many days
const SIM_DAYS = 30;       // SIM lines expiring within this many days
const fmt = (n) => 'RM ' + Number(n || 0).toLocaleString('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// same rule as the tracker page: digits only, a leading 0 becomes 60
const waLink = (phone) => { const d = String(phone || '').replace(/\D/g, ''); return d ? 'https://wa.me/' + (d.startsWith('0') ? '6' + d : d) : ''; };
const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const day = (d) => (d ? String(d).slice(0, 10) : '');

async function build() {
  const myt = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);   // today in Malaysia
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const follow = await q(`SELECT o.unit, o.name, o.phone, p.name AS project, DATE_FORMAT(o.next_followup,'%Y-%m-%d') AS d
      FROM upcoming_owners o LEFT JOIN upcoming_projects p ON p.id = o.project_id
      WHERE o.next_followup IS NOT NULL AND o.next_followup <= DATE_ADD(?, INTERVAL ? DAY) ORDER BY o.next_followup`, [myt, SOON_DAYS]);
  const tenancy = await q(`SELECT o.unit, o.name, p.name AS project, DATE_FORMAT(o.tenancy_end,'%Y-%m-%d') AS d
      FROM upcoming_owners o LEFT JOIN upcoming_projects p ON p.id = o.project_id
      WHERE o.tenancy_end IS NOT NULL AND o.tenancy_end >= ? AND o.tenancy_end <= DATE_ADD(?, INTERVAL ? DAY) ORDER BY o.tenancy_end`, [myt, myt, SOON_DAYS]);
  const bills = await q(`SELECT u.name AS unit, COUNT(*) AS n, SUM(COALESCE(i.amount,0)) AS total
      FROM rental_bill_items i JOIN rental_bills b ON b.id = i.bill_id JOIN rental_units u ON u.id = b.unit_id
      WHERE i.status IN ('pending','unpaid') GROUP BY u.id, u.name ORDER BY u.sort_order, u.name`);
  const sims = await q(`SELECT alias, telco, DATE_FORMAT(exp_date,'%Y-%m-%d') AS d FROM sims
      WHERE exp_date <= DATE_ADD(?, INTERVAL ? DAY) ORDER BY exp_date`, [myt, SIM_DAYS]);

  const L = [`Tracker 每日摘要 · ${myt}`, ''];
  const sec = (title, rows, line) => { if (rows.length) { L.push(`【${title}】`); rows.forEach((r) => L.push('- ' + line(r))); L.push(''); } };
  const tag = (d) => (d < myt ? `已过期 ${d}` : d === myt ? '今天' : d);
  sec('Upcoming Listing 跟进', follow, (r) => `${r.project || ''} ${r.unit}${r.name ? ' · ' + r.name : ''} — ${tag(r.d)}${waLink(r.phone) ? ' — WhatsApp: ' + waLink(r.phone) : ''}`);
  sec(`租约 ${SOON_DAYS} 天内到期`, tenancy, (r) => `${r.project || ''} ${r.unit}${r.name ? ' · ' + r.name : ''} — ${r.d}`);
  if (bills.length) {
    const sum = bills.reduce((a, r) => a + Number(r.total || 0), 0), cnt = bills.reduce((a, r) => a + Number(r.n), 0);
    L.push(`【待付账单】共 ${cnt} 项，合计 ${fmt(sum)}`);
    bills.forEach((r) => L.push(`- ${r.unit}: ${r.n} 项, ${fmt(r.total)}`));
    L.push('');
  }
  sec(`SIM 卡 ${SIM_DAYS} 天内到期`, sims, (r) => `${r.alias} (${r.telco}) — ${tag(r.d)}`);
  if (L.length === 2) L.push('今日无事项。', '');
  return { text: L.join('\n'), html: toHtml(L, follow) };
}


// HTML version: same lines as the text one; each Upcoming Listing follow-up line gets a WhatsApp button (the only place a phone number is used)
function toHtml(L, follow) {
  let inFollow = false, i = 0, out = [];
  for (const line of L) {
    if (line.startsWith('【')) { inFollow = line.startsWith('【Upcoming'); i = 0; out.push(`<h3 style="margin:18px 0 6px;font-size:15px">${esc(line)}</h3>`); continue; }
    if (!line) continue;
    if (line.startsWith('- ')) {
      let text = line.slice(2), btn = '';
      if (inFollow) {
        const r = follow[i++], u = r && waLink(r.phone);
        text = text.replace(/ — WhatsApp: \S+$/, '');
        if (u) btn = ` <a href="${esc(u)}" style="display:inline-block;margin-left:6px;padding:3px 10px;border-radius:999px;background:#25D366;color:#fff;text-decoration:none;font-size:13px;font-weight:600">WhatsApp</a>`;
      }
      out.push(`<div style="margin:4px 0">• ${esc(text)}${btn}</div>`);
    } else out.push(`<div style="margin:4px 0">${esc(line)}</div>`);
  }
  return `<div style="font:14px/1.5 -apple-system,Segoe UI,sans-serif;color:#111">${out.join('')}</div>`;
}

(async () => {
  const { text: body, html } = await build();
  if (!process.argv.includes('--send')) { console.log(body); return; }
  const { RESEND_API_KEY: key, DIGEST_TO: to } = process.env;
  if (!key || !to) throw new Error('RESEND_API_KEY / DIGEST_TO are not set');
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'Tracker <onboarding@resend.dev>', to: [to], subject: SUBJECT, text: body, html }),
  });
  if (!r.ok) { console.error('send failed:', r.status, (await r.text()).replace(key, '***').slice(0, 300)); process.exitCode = 1; } else console.log('sent');
})().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => pool.end());
