// Visit statistics for malaianjiashouji.com, kept on this server only (no outside service).
// The page sends small events (a screen opened, a contact button tapped, the page hidden with the seconds it was
// looked at); each is one line in stats-data/<Malaysian date>.jsonl. A visitor is a random id the browser keeps,
// a visit (session) a random id that lasts until 30 minutes without use. The IP address is only used to look up
// the country and city (DB-IP Lite database) and is not stored.
const fs = require('fs');
const path = require('path');

const DIR = process.env.STATS_DIR || path.join(__dirname, '..', 'stats-data');
const GEO_DB = process.env.GEO_DB || '/var/lib/dbip/dbip-city-lite.mmdb';
const KEEP_DAYS = 400;
const EVENTS = new Set(['view', 'map', 'area', 'condo', 'listing', 'search', 'place', 'wa', 'tel', 'book', 'owner', 'share', 'wechat', 'hide', 'show']);
const SCREENS = new Set(['view', 'map', 'area', 'condo', 'listing', 'place']);
const CONTACTS = ['wa', 'book', 'tel', 'owner', 'wechat', 'share'];
const BOT = /bot|crawl|spider|slurp|headless|lighthouse|pagespeed|preview|facebookexternalhit|bingpreview|python|curl|wget|httpclient|axios|node-fetch|go-http|java\/|phantom|puppeteer|playwright|selenium/i;

fs.mkdirSync(DIR, { recursive: true });

// ---------- where from: country and city ----------
let geo = null;
try {
  const { Reader } = require('mmdb-lib');
  geo = new Reader(fs.readFileSync(GEO_DB));
} catch (e) {
  console.warn('stats: no country/city lookup (' + (e.code || e.message) + ')');
}
function place(ip) {
  if (!geo || !ip) return {};
  try {
    const r = geo.get(String(ip).replace(/^::ffff:/, ''));
    if (!r) return {};
    const n = (o) => (o && o.names && (o.names['zh-CN'] || o.names.en)) || '';
    return { cc: (r.country && r.country.iso_code) || '', ci: (n(r.city) || n(r.subdivisions && r.subdivisions[0])).replace(/\s*\(.*\)$/, '') };   // "Haidian (Haidian Qu)" -> "Haidian"
  } catch { return {}; }
}

// ---------- which phone or computer, inside which app ----------
function device(ua) {
  return /iPad/.test(ua) ? 'iPad' : /iPhone|iPod/.test(ua) ? 'iPhone' : /Android/.test(ua) ? (/Mobile/.test(ua) ? 'Android' : 'Android 平板')
    : /Windows/.test(ua) ? 'Windows 电脑' : /Macintosh|Mac OS X/.test(ua) ? 'Mac 电脑' : /Linux|CrOS/.test(ua) ? 'Linux 电脑' : '其他';
}
function inApp(ua) {
  return /MicroMessenger/i.test(ua) ? '微信' : /xhsdiscover|XiaoHongShu|discover\//i.test(ua) ? '小红书' : /FBAN|FBAV|FB_IAB/.test(ua) ? 'Facebook'
    : /Instagram/.test(ua) ? 'Instagram' : /WhatsApp/i.test(ua) ? 'WhatsApp' : /\bLine\//.test(ua) ? 'LINE' : /Weibo/i.test(ua) ? '微博'
      : /DingTalk/i.test(ua) ? '钉钉' : /QQ\//.test(ua) ? 'QQ' : /TikTok|musical_ly|aweme/i.test(ua) ? '抖音 / TikTok' : '';
}
// where the visit came from: the page before it, a ?from= / utm_source mark, or the app it was opened in
function source(ref, mark, app, first) {
  const m = String(mark || '').toLowerCase().slice(0, 30);
  if (m) return /xhs|xiaohongshu|rednote/.test(m) ? '小红书' : /wechat|weixin|wx/.test(m) ? '微信' : /fb|facebook/.test(m) ? 'Facebook' : /ig|insta/.test(m) ? 'Instagram' : /wa|whatsapp/.test(m) ? 'WhatsApp' : '标记：' + m;
  let h = '';
  try { h = ref ? new URL(ref).hostname.replace(/^www\./, '') : ''; } catch { h = ''; }
  if (h) {
    if (/(^|\.)google\./.test(h)) return 'Google 搜索';
    if (/baidu\./.test(h)) return '百度';
    if (/bing\.com$/.test(h)) return 'Bing 搜索';
    if (/sogou|so\.com|sm\.cn|quark/.test(h)) return '其他中文搜索';
    if (/xiaohongshu|xhslink|rednote/.test(h)) return '小红书';
    if (/weixin|wechat|qq\.com/.test(h)) return '微信';
    if (/facebook|fb\.com|messenger/.test(h)) return 'Facebook';
    if (/instagram/.test(h)) return 'Instagram';
    if (/whatsapp/.test(h)) return 'WhatsApp';
    if (/t\.co$|twitter|x\.com/.test(h)) return 'X';
    if (/threads/.test(h)) return 'Threads';
    if (/mboutiquehomes/.test(h)) return 'mboutiquehomes 主站';
    if (/malaianjiashouji/.test(h)) return '';            // a page of this site: not a new source
    return '其他网站：' + h.slice(0, 40);
  }
  if (app) return app;
  return first === 'listing' ? '分享的房源链接' : '直接打开 / 书签';
}

// ---------- recording ----------
const hex = (s) => typeof s === 'string' && /^[0-9a-f]{16}$/.test(s);
const txt = (s, n) => (s == null ? '' : String(s).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n));
const myDay = (t) => new Date(t + 8 * 3600e3).toISOString().slice(0, 10);     // Malaysia is UTC+8 all year

function record(req, body) {
  const ua = String(req.get('user-agent') || '');
  if (!ua || BOT.test(ua)) return 0;
  const b = body || {};
  if (!hex(b.v) || !hex(b.s) || !hex(b.k) || !Array.isArray(b.e) || !b.e.length) return 0;
  const now = Date.now(), at = place(req.ip), dv = device(ua), ap = inApp(ua);
  const firstEv = b.e[0] && b.e[0][0];
  const src = b.r !== undefined || b.u !== undefined ? source(b.r, b.u, ap, firstEv === 'view' ? txt(b.e[0][1], 1) && 'listing' : '') : undefined;
  const lines = [];
  for (const e of b.e.slice(0, 40)) {
    if (!Array.isArray(e) || !EVENTS.has(e[0])) continue;
    const ago = Math.min(Math.max(Number(e[3]) || 0, 0), 120e3);       // events wait a moment on the phone before they are sent
    const o = { t: now - ago, v: b.v, s: b.s, k: b.k, e: e[0] };
    if (e[1] != null && e[1] !== '') o.a = txt(e[1], 60);
    if (e[2] != null && e[2] !== '') o.b = txt(e[2], 120);
    if (e[0] === 'hide') o.x = Math.min(Math.max(Math.round(Number(e[4]) || 0), 0), 6 * 3600);   // seconds the page was looked at so far
    if (src !== undefined && !lines.length) o.src = src;
    if (at.cc) o.cc = at.cc;
    if (at.ci) o.ci = txt(at.ci, 40);
    o.dv = dv; if (ap) o.ap = ap;
    if (b.w) o.w = Math.min(Math.max(Math.round(Number(b.w)) || 0, 0), 9999);
    lines.push(JSON.stringify(o));
  }
  if (!lines.length) return 0;
  const file = path.join(DIR, myDay(now) + '.jsonl'), text = lines.join('\n') + '\n';
  fs.appendFile(file, text, (err) => {
    if (err && err.code === 'ENOENT') fs.mkdir(DIR, { recursive: true }, () => fs.appendFile(file, text, () => {}));     // the folder was removed
    else if (err) console.warn('stats:', err.message);
  });
  return lines.length;
}

// old days are removed once a day
function prune() {
  const keep = myDay(Date.now() - KEEP_DAYS * 86400e3);
  fs.readdir(DIR, (err, names) => {
    if (err) return;
    names.filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n) && n.slice(0, 10) < keep).forEach((n) => fs.unlink(path.join(DIR, n), () => {}));
  });
}
setInterval(prune, 86400e3).unref(); prune();

// ---------- the report for the admin page ----------
const COUNTRY = { MY: '马来西亚', CN: '中国', SG: '新加坡', HK: '香港', TW: '台湾', MO: '澳门', US: '美国', GB: '英国', AU: '澳大利亚', CA: '加拿大', JP: '日本', KR: '韩国', TH: '泰国', ID: '印尼', VN: '越南', PH: '菲律宾', IN: '印度', AE: '阿联酋', NZ: '新西兰', DE: '德国', FR: '法国', NL: '荷兰', IE: '爱尔兰', BN: '文莱' };
const DAY = /^\d{4}-\d{2}-\d{2}$/;
function days(from, to) {
  const out = []; let t = Date.parse(from + 'T00:00:00Z');
  const end = Date.parse(to + 'T00:00:00Z');
  while (t <= end && out.length < 400) { out.push(new Date(t).toISOString().slice(0, 10)); t += 86400e3; }
  return out;
}
async function read(day) {
  try {
    const raw = await fs.promises.readFile(path.join(DIR, day + '.jsonl'), 'utf8');
    return raw.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}
const top = (m, n = 10) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, c]) => ({ k, n: c }));
const inc = (m, k, by = 1) => { if (k) m.set(k, (m.get(k) || 0) + by); };

async function report(q) {
  const today = myDay(Date.now());
  const to = DAY.test(q.to || '') ? q.to : today, from = DAY.test(q.from || '') && q.from <= to ? q.from : to;
  const list = days(from, to);
  const all = (await Promise.all(list.map(read))).flat().sort((a, b) => a.t - b.t);

  // visits
  const S = new Map();
  for (const r of all) {
    let s = S.get(r.s);
    if (!s) S.set(r.s, s = { v: r.v, t0: r.t, t1: r.t, ev: [], loads: new Map(), cc: '', ci: '', dv: r.dv || '', ap: r.ap || '', src: '' });
    s.t1 = r.t;
    if (!s.src && r.src) s.src = r.src;
    if (!s.cc && r.cc) { s.cc = r.cc; s.ci = r.ci || ''; }
    let L = s.loads.get(r.k);
    if (!L) s.loads.set(r.k, L = { t0: r.t, t1: r.t, x: 0 });
    L.t1 = r.t; if (r.x) L.x = Math.max(L.x, r.x);
    s.ev.push(r);
  }
  const dur = (s) => [...s.loads.values()].reduce((t, L) => t + (L.x || Math.round((L.t1 - L.t0) / 1000)), 0);

  const visitors = new Set(), daily = new Map(list.map((d) => [d, { d, visitors: new Set(), visits: 0, views: 0, contacts: 0 }]));
  const src = new Map(), cty = new Map(), city = new Map(), dev = new Map(), app = new Map();
  const listing = new Map(), listingName = new Map(), condo = new Map(), area = new Map(), search = new Map(), plc = new Map();
  const contact = new Map(CONTACTS.map((k) => [k, 0])), contactOn = new Map();
  const scr = new Map();      // screen -> [seconds, times]
  let views = 0, totalDur = 0, bounce = 0;
  for (const s of S.values()) {
    visitors.add(s.v);
    const d = daily.get(myDay(s.t0)); if (d) { d.visitors.add(s.v); d.visits++; }
    inc(src, s.src || '未知'); inc(cty, s.cc ? (COUNTRY[s.cc] || s.cc) : '未知'); if (s.ci) inc(city, (COUNTRY[s.cc] || s.cc) + ' · ' + s.ci);
    inc(dev, s.dv || '其他'); inc(app, s.ap || '浏览器');
    const D = dur(s); totalDur += D;
    const screens = s.ev.filter((r) => SCREENS.has(r.e));
    if (screens.length <= 1 && !s.ev.some((r) => CONTACTS.includes(r.e))) bounce++;
    s.ev.forEach((r, i) => {
      const dd = daily.get(myDay(r.t));
      if (SCREENS.has(r.e)) { views++; if (dd) dd.views++; }
      if (r.e === 'listing' && r.a) { inc(listing, r.a); if (r.b) listingName.set(r.a, r.b); }
      if (r.e === 'condo' && r.b) inc(condo, r.b);
      if (r.e === 'area' && r.a) inc(area, r.a);
      if (r.e === 'search' && r.b) inc(search, r.b.toLowerCase());
      if (r.e === 'place' && r.b) inc(plc, r.b);
      if (CONTACTS.includes(r.e)) { inc(contact, r.e); if (dd && r.e !== 'share') dd.contacts++; if (r.b && r.e !== 'share') inc(contactOn, r.b); }
      if (SCREENS.has(r.e)) {       // time on a screen: until the next thing that happened, the page hidden, or at most 10 minutes
        const nx = s.ev.slice(i + 1).find((n) => n.k === r.k && (SCREENS.has(n.e) || n.e === 'hide'));
        if (nx) { const sec = Math.min((nx.t - r.t) / 1000, 600); const c = scr.get(r.e) || [0, 0]; c[0] += sec; c[1]++; scr.set(r.e, c); }
      }
    });
  }
  const AREA = { klcc: 'KLCC', montkiara: 'Mont Kiara', ampang: 'Ampang', bukittunku: 'Bukit Tunku', damansara: 'Damansara Heights', kepong: 'Kepong', desaparkcity: 'Desa ParkCity', near: '地标附近' };
  const byVisitor = new Map();      // a visitor's visits in time order: "the 2nd time here"
  for (const s of [...S.values()].sort((a, b) => a.t0 - b.t0)) { if (!byVisitor.has(s.v)) byVisitor.set(s.v, []); byVisitor.get(s.v).push(s); }
  const hourly = Array.from({ length: 24 }, () => 0);
  for (const s of S.values()) hourly[new Date(s.t0 + 8 * 3600e3).getUTCHours()]++;
  const recent = [...S.values()].sort((a, b) => b.t0 - a.t0).slice(0, 200).map((s) => {
    const steps = [];
    for (const r of s.ev) {
      if (r.e === 'hide' || r.e === 'show') continue;
      const label = r.e === 'area' ? AREA[r.a] || r.a : r.b || r.a || '';
      const last = steps[steps.length - 1];
      if (last && last.e === r.e && last.l === label) continue;
      steps.push({ e: r.e, l: label, t: Math.round((r.t - s.t0) / 1000), at: r.t, ...(r.e === 'listing' && /^[0-9a-f]{10}$/.test(r.a || '') ? { a: r.a } : {}) });   // a: the listing's public number, so the admin page can open it
    }
    steps.forEach((st, i) => { const nx = steps[i + 1]; st.d = Math.min(Math.round(((nx ? nx.at : s.t1) - st.at) / 1000), 3600); delete st.at; });   // seconds until the next step (or the end)
    const mine = byVisitor.get(s.v);
    return { t: s.t0, end: s.t1, v: s.v.slice(0, 6), nth: mine.indexOf(s) + 1, cc: COUNTRY[s.cc] || s.cc, ci: s.ci, dv: s.dv, ap: s.ap, src: s.src || '未知', d: dur(s), steps: steps.slice(0, 60) };
  });
  return {
    from, to, today,
    visitors: visitors.size, visits: S.size, views, avg: S.size ? Math.round(totalDur / S.size) : 0, bounce: S.size ? Math.round(bounce * 100 / S.size) : 0,
    contacts: Object.fromEntries(contact),
    daily: [...daily.values()].map((d) => ({ d: d.d, visitors: d.visitors.size, visits: d.visits, views: d.views, contacts: d.contacts })),
    sources: top(src), countries: top(cty), cities: top(city), devices: top(dev), apps: top(app),
    listings: top(listing, 15).map((o) => ({ ...o, name: listingName.get(o.k) || '' })),
    condos: top(condo, 15), areas: top(area).map((o) => ({ ...o, k: AREA[o.k] || o.k })), searches: top(search, 20), places: top(plc),
    contactFrom: top(contactOn, 10),
    screens: [...scr.entries()].map(([k, [sec, n]]) => ({ k, n, avg: Math.round(sec / n) })),
    recent, hourly,
    geo: !!geo,
  };
}

module.exports = { record, report };
