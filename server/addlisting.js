// 收录房源 (admin only): the admin pastes an iProperty listing link on malaianjiashouji.com (developer view, ?dev=1);
// qdconnect's add_listing.py reads the page through the proxy and writes it into listing_log.jsonl like the daily runs.
// Reading the page can take a minute (Chrome may have to pass the Cloudflare check), so it runs as a job the page asks about.
// The answer gives only our own link, never the source link, agent or original id.
const crypto = require('crypto');
const { spawn } = require('child_process');
const explore = require('./explore');

const QD = process.env.QD_DIR || '/var/www/qdconnect';
const DATA_DIR = process.env.EXPLORE_DATA_DIR || QD;
const jobs = new Map();
let running = null;

function linkOf(text) {
  const m = /https?:\/\/[^\s"'<>，。]+/i.exec(String(text || ''));
  if (!m) return null;
  try {
    const u = new URL(m[0]);
    if (!/(^|\.)iproperty\.com\.my$/i.test(u.hostname) || !/\/(rent|sale)-\d{5,12}\/?$/.test(u.pathname)) return null;
    return 'https://www.iproperty.com.my' + u.pathname;
  } catch (e) { return null; }
}

function finish(job, d) {
  running = null;
  if (!d || !d.ok) { job.state = 'error'; job.error = (d && d.error) || '收录失败，请稍后再试'; return; }
  const id = crypto.createHash('sha1').update('mbh-explore|' + d.id).digest('hex').slice(0, 10);
  explore.refresh();
  const x = explore.get().items.find((i) => i.id === id);
  if (!x) { job.state = 'error'; job.error = '读到了，但这套房源没能放进网站（价格或区域不对）'; return; }
  job.state = 'done';
  job.result = {
    added: !!d.added, project: x.project, kind: x.kind, area: x.area, price: x.price, photos: x.photos.length, pin: x.lat != null,
    url: `https://malaianjiashouji.com/${explore.SLUG[x.area]}/${id}`,
  };
}

function start(text) {
  const url = linkOf(text);
  if (!url) return { error: '请贴 iProperty 的房源链接（像 iproperty.com.my/property/…/rent-123456/）' };
  if (running) return { error: '上一个还在收录，请等它完成' };
  const key = crypto.randomBytes(8).toString('hex');
  const job = { state: 'running', step: 'start', at: Date.now() };
  jobs.set(key, job);
  running = key;
  for (const [k, j] of jobs) if (Date.now() - j.at > 30 * 60e3) jobs.delete(k);
  let out = '';
  const p = spawn(QD + '/venv/bin/python', [QD + '/add_listing.py', url, '--dir', DATA_DIR], { cwd: QD, stdio: ['ignore', 'pipe', 'ignore'] });
  const timer = setTimeout(() => p.kill('SIGTERM'), 240e3);
  p.stdout.on('data', (b) => {
    out += b; if (out.length > 1e5) out = out.slice(-1e4);
    const m = out.match(/\{"step": "(\w+)"\}\n(?![\s\S]*\{"step")/);   // the latest step line
    if (m) job.step = m[1];
  });
  p.on('error', () => { clearTimeout(timer); finish(job, { error: '服务器上的收录程序启动不了' }); });
  p.on('close', () => {
    clearTimeout(timer);
    let d = null;
    const last = out.trim().split('\n').pop();
    try { d = JSON.parse(last); } catch (e) { d = { error: '读取超时或出错，请过几分钟再试' }; }
    finish(job, d);
  });
  return { job: key };
}

function status(key) {
  const j = /^[0-9a-f]{16}$/.test(key) && jobs.get(key);
  if (!j) return null;
  return { state: j.state, step: j.step, error: j.error, result: j.result, secs: Math.round((Date.now() - j.at) / 1000) };
}

module.exports = { start, status, linkOf };
