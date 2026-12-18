// Leads from the ad landing page (/semi-d): saved in the database and sent to Telegram straight away,
// so a visitor who fills in the form but never presses "send" in WhatsApp is still not lost.
// Telegram: TG_BOT_TOKEN and TG_CHAT_ID in .env (the same main bot as the WhatsApp inbox alerts).
const pool = require('./db');

const CHOICES = { bungalow: 'Bungalow', 'semi-d': 'Semi-D' };

let ready = null;
function ensureLeads() {
  if (!ready) {
    ready = pool.query(`CREATE TABLE IF NOT EXISTS landing_leads (
        id          INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        page        VARCHAR(60)  NOT NULL DEFAULT '',
        name        VARCHAR(100) NOT NULL,
        phone       VARCHAR(20)  NOT NULL,
        choice      VARCHAR(20)  NOT NULL DEFAULT '',
        source      VARCHAR(500) NOT NULL DEFAULT '',
        ip          VARCHAR(64)  NOT NULL DEFAULT '',
        user_agent  VARCHAR(300) NOT NULL DEFAULT '',
        KEY created_at (created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

class LeadError extends Error {}

// Malaysian mobile numbers: 01x-xxx xxxx (10–11 digits), also written +60 / 60
function cleanPhone(raw) {
  let d = String(raw || '').replace(/[^\d+]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (d.startsWith('60')) d = '0' + d.slice(2);
  if (!/^01\d{8,9}$/.test(d)) return null;
  return d;
}
const prettyPhone = (d) => d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 6)} ${d.slice(6)}` : `${d.slice(0, 3)}-${d.slice(3, 7)} ${d.slice(7)}`;

function check(body) {
  const b = body || {};
  if (b.website) throw new LeadError('spam');                       // hidden field: only bots fill it in
  const name = String(b.name || '').replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > 80) throw new LeadError('请填写名字');
  const phone = cleanPhone(b.phone);
  if (!phone) throw new LeadError('请填写正确的手机号码');
  const choice = CHOICES[b.choice] ? b.choice : '';
  if (!choice) throw new LeadError('请选择 Bungalow 或 Semi-D');
  if (b.consent !== true) throw new LeadError('请勾选同意');
  const page = String(b.page || '').slice(0, 60);
  const source = String(b.source || '').slice(0, 500);               // utm_* / fbclid from the ad link
  return { name, phone, choice, page, source };
}

async function notify(lead, id) {
  const token = process.env.TG_BOT_TOKEN, chat = process.env.TG_CHAT_ID;
  if (!token || !chat) return;
  const time = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Kuala_Lumpur', hour12: false });
  const text = [
    '🏠 新登记（广告 landing page）',
    `名字：${lead.name}`,
    `电话：${prettyPhone(lead.phone)}`,
    `喜欢：${CHOICES[lead.choice]}`,
    `时间：${time}`,
    `WhatsApp：https://wa.me/6${lead.phone}`,
    `#lead${id}`,
  ].join('\n');
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) console.warn('⚠ Telegram 通知失败：', res.status);
  } catch (e) { console.warn('⚠ Telegram 通知失败：', e.message); }
}

async function addLead(body, req) {
  const lead = check(body);
  await ensureLeads();
  const [r] = await pool.query(
    'INSERT INTO landing_leads (page, name, phone, choice, source, ip, user_agent) VALUES (?,?,?,?,?,?,?)',
    [lead.page, lead.name, lead.phone, lead.choice, lead.source, String(req.ip || '').slice(0, 64), String(req.get('user-agent') || '').slice(0, 300)]);
  notify(lead, r.insertId);                                           // not awaited: the visitor goes on to WhatsApp at once
  return { id: r.insertId, lead };
}

module.exports = { ensureLeads, addLead, LeadError, cleanPhone };
