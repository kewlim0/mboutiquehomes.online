// Daily "Tracker 每日摘要": builds a short plain-text summary from the tracker tables and (with --send) emails it through Gmail SMTP (curl).
// Names, units, dates and amounts only: no phone numbers, passports or account numbers.
// Settings come from the env file (DB_*) plus DIGEST_SMTP_USER / DIGEST_SMTP_PASS / DIGEST_TO (kept only on the server, never in git).
// Usage: node scripts/tracker-digest.js          (print only)      node scripts/tracker-digest.js --send
require('dotenv').config(process.env.ENV_FILE ? { path: process.env.ENV_FILE } : undefined);
const { spawnSync } = require('child_process');
const pool = require('../server/db');

const SUBJECT = 'Tracker 每日摘要';
const SOON_DAYS = 7;       // follow-ups and tenancy ends within this many days
const SIM_DAYS = 30;       // SIM lines expiring within this many days
const fmt = (n) => 'RM ' + Number(n || 0).toLocaleString('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = (d) => (d ? String(d).slice(0, 10) : '');

async function build() {
  const myt = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);   // today in Malaysia
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const follow = await q(`SELECT o.unit, o.name, p.name AS project, DATE_FORMAT(o.next_followup,'%Y-%m-%d') AS d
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
  sec('Upcoming Listing 跟进', follow, (r) => `${r.project || ''} ${r.unit}${r.name ? ' · ' + r.name : ''} — ${tag(r.d)}`);
  sec(`租约 ${SOON_DAYS} 天内到期`, tenancy, (r) => `${r.project || ''} ${r.unit}${r.name ? ' · ' + r.name : ''} — ${r.d}`);
  if (bills.length) {
    const sum = bills.reduce((a, r) => a + Number(r.total || 0), 0), cnt = bills.reduce((a, r) => a + Number(r.n), 0);
    L.push(`【待付账单】共 ${cnt} 项，合计 ${fmt(sum)}`);
    bills.forEach((r) => L.push(`- ${r.unit}: ${r.n} 项, ${fmt(r.total)}`));
    L.push('');
  }
  sec(`SIM 卡 ${SIM_DAYS} 天内到期`, sims, (r) => `${r.alias} (${r.telco}) — ${tag(r.d)}`);
  if (L.length === 2) L.push('今日无事项。', '');
  return L.join('\n');
}

(async () => {
  const body = await build();
  if (!process.argv.includes('--send')) { console.log(body); return; }
  const { DIGEST_SMTP_USER: user, DIGEST_SMTP_PASS: pass, DIGEST_TO: to } = process.env;
  if (!user || !pass || !to) throw new Error('DIGEST_SMTP_USER / DIGEST_SMTP_PASS / DIGEST_TO are not set');
  const fs = require('fs'), os = require('os'), path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-')), mailFile = path.join(dir, 'm.eml');
  const subj = '=?UTF-8?B?' + Buffer.from(SUBJECT).toString('base64') + '?=';
  fs.writeFileSync(mailFile, `From: ${user}\r\nTo: ${to}\r\nSubject: ${subj}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n`
    + Buffer.from(body).toString('base64').replace(/(.{76})/g, '$1\r\n') + '\r\n', { mode: 0o600 });
  const r = spawnSync('curl', ['--silent', '--show-error', '--ssl-reqd', '--url', 'smtps://smtp.gmail.com:465', '--mail-from', user, '--mail-rcpt', to,
    '--upload-file', mailFile, '--config', '-'], { input: `user = "${user}:${pass}"\n`, encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true });
  if (r.status !== 0) { console.error('send failed:', (r.stderr || '').replace(pass, '***').trim()); process.exitCode = 1; } else console.log('sent');
})().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => pool.end());
