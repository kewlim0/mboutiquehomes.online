// 路程对比 (admin only): two listings going to the same place, by car and on foot, for the short videos.
// Read by malaianjiashouji.com/admin/trip (made to be screen-recorded) and by the video maker on the Pi
// (header X-Trip-Key, the key in TRIP_KEY of .env: it opens these two answers only, nothing else of the admin).
// Admin only, so a listing's rough position may be used; the answer says so (exact: false), shown as 约.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const explore = require('./explore');
const PLACES = require('./places');

const HIGH = /condominium|service residence|apartment|serviced|duplex|penthouse|soho|flat/i;
const LANDED = /house|villa|bungalow|terrace|semi-d|link|cluster|townhouse|detached/i;
const kindOf = (x) => (LANDED.test(x.type) && !/land/i.test(x.type) ? '地屋' : HIGH.test(x.type) && x.sqft >= 1800 ? '大平层' : '公寓');
const low = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
const km = (a, b) => Math.hypot((a[1] - b[1]) * 110.57, (a[0] - b[0]) * 111.32 * Math.cos(a[1] * Math.PI / 180));   // straight line, [lng, lat]

// the key of the video maker: compared in constant time; no key set = this door is shut
function keyOk(req) {
  const want = process.env.TRIP_KEY || '', got = String(req.get('x-trip-key') || '');
  if (want.length < 24 || got.length !== want.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

// a place by its name or any of its other words: "双子塔", "klcc", "garden international"
function placeOf(q) {
  const s = low(q); if (!s) return null;
  return PLACES.find((p) => low(p[1]) === s) || PLACES.find((p) => low(p[1]).includes(s)) || PLACES.find((p) => low(p[2]).split(' ').includes(s)) || PLACES.find((p) => low(p[2]).includes(s)) || null;
}

// listings by project name, price first close to the asked one: for finding the ids
function find(q) {
  const s = low(q.q), price = Number(q.price) || 0;
  if (s.length < 2) return { error: 'q' };
  const out = explore.get().items.filter((x) => x.kind === 'sale' && !x.com && low(x.project).includes(s))
    .sort((a, b) => (price ? Math.abs(a.price - price) - Math.abs(b.price - price) : b.price - a.price)).slice(0, 20)
    .map((x) => ({ id: x.id, project: x.project, area: x.area, kind: kindOf(x), type: x.type, price: x.price, beds: x.beds, sqft: x.sqft, exact: !!x.exact }));
  return { items: out };
}

const one = (l) => (l ? { min: Math.max(1, Math.round(l.s / 60)), s: l.s, km: Math.round(l.m / 100) / 10, m: Math.round(l.m), line: l.line } : null);
async function trip(q) {
  const ids = [q.a, q.b].map((v) => String(v || ''));
  const p = placeOf(q.to);
  if (!p) return { error: 'place', hint: '用 /api/explore/places 里的名字，例如 双子塔、花园国际学校' };
  const all = explore.get().items, homes = ids.map((id) => /^[0-9a-f]{10}$/.test(id) && all.find((x) => x.id === id));
  if (!homes[0] || !homes[1]) return { error: 'listing' };
  // a better position of a home, when known (apos=lat,lng): the listing's own is only rough when exact is false
  const pos = [q.apos, q.bpos].map((v) => { const m = /^\s*(-?\d{1,2}(?:\.\d{1,8})?)\s*,\s*(-?\d{1,3}(?:\.\d{1,8})?)\s*$/.exec(String(v || '')); return m ? [Number(m[1]), Number(m[2])] : null; });
  if (pos.some((p, i) => p && Math.hypot(p[0] - homes[i].lat, p[1] - homes[i].lng) > 0.3)) return { error: 'pos too far' };   // about 30 km: a typo, not the same home
  homes.forEach((x, i) => { if (pos[i]) homes[i] = { ...x, lat: pos[i][0], lng: pos[i][1], exact: true, given: true }; });
  if (homes.some((x) => !(x.lat && x.lng))) return { error: 'no position' };
  const end = explore.placeEnd(p);
  const legs = await Promise.all(homes.map((x) => explore.routeAt([x.lng, x.lat], end, null)));
  if (legs.some((d) => d.error)) return { error: 'route' };
  const key = keyOf(ids[0], ids[1], p[1], pos);
  return {
    key, video: fs.existsSync(vfile(key)), shared: !!readShares()[key],
    to: { name: p[1], kind: p[0], lat: p[3], lng: p[4], end: [end[1], end[0]] },
    homes: homes.map((x, i) => ({
      id: x.id, project: x.project, area: x.area, kind: kindOf(x), type: x.type, price: x.price, beds: x.beds, sqft: x.sqft,
      photo: x.photo || null, lat: x.lat, lng: x.lng, exact: !!x.exact, given: x.given || undefined,
      straight: Math.round(km([x.lng, x.lat], [p[4], p[3]]) * 10) / 10,
      car: one(legs[i].car), foot: one(legs[i].foot),
    })),
    note: '开车时间没有算塞车；exact 为 false 的房子位置是大概的（显示「约」），知道准确位置可以加 apos=lat,lng / bpos=lat,lng。路线：OpenStreetMap',
  };
}

// ---- 分享 (public): a pair + place I have shared or recorded can be opened by anyone at /route?a=&b=&to=.
// Only what the map needs is kept for it (no project, price, photo, agent): the numbers as they were when shared.
// One video per pair + place, kept until it is recorded again.
const SDIR = process.env.STATS_DIR || path.join(__dirname, '..', 'stats-data');
const SFILE = path.join(SDIR, 'trip-shares.json'), VSTORE = path.join(SDIR, 'trip-videos');
const posKey = (v) => (v ? v[0].toFixed(5) + ',' + v[1].toFixed(5) : '');
function keyOf(a, b, place, pos) { return crypto.createHash('sha1').update([a, b, place, posKey(pos && pos[0]), posKey(pos && pos[1])].join('|')).digest('hex').slice(0, 16); }
const vfile = (key) => path.join(VSTORE, key + '.mp4');
let shares = null;
function readShares() { if (!shares) { try { shares = JSON.parse(fs.readFileSync(SFILE, 'utf8')); } catch (e) { shares = {}; } } return shares; }
function writeShares() {
  const s = readShares(), keys = Object.keys(s).sort((x, y) => s[y].t - s[x].t);
  for (const k of keys.slice(500)) delete s[k];
  fs.mkdirSync(SDIR, { recursive: true }); fs.writeFileSync(SFILE + '.tmp', JSON.stringify(s)); fs.renameSync(SFILE + '.tmp', SFILE);
}
const pub = (d) => ({
  to: d.to,
  homes: d.homes.map((h) => ({ kind: h.kind, lat: h.lat, lng: h.lng, exact: h.exact, given: h.given, car: h.car && { min: h.car.min, s: h.car.s, km: h.car.km, m: h.car.m, line: h.car.line } })),
});
async function share(body) {
  const b = body || {}, q = { a: String(b.a || ''), b: String(b.b || ''), to: String(b.to || '双子塔') };
  if (b.apos) q.apos = String(b.apos); if (b.bpos) q.bpos = String(b.bpos);
  const d = await trip(q);
  if (d.error) return d;
  const s = readShares(); s[d.key] = { t: Date.now(), q: { a: q.a, b: q.b, to: d.to.name, apos: q.apos, bpos: q.bpos }, data: pub(d) }; writeShares();
  const u = new URLSearchParams({ a: q.a, b: q.b, to: d.to.name }); if (q.apos) u.set('apos', q.apos); if (q.bpos) u.set('bpos', q.bpos);
  return { key: d.key, path: '/route?' + u };
}
// the public side: only a shared one, found by the same link
function keyFromQuery(q) {
  const p = placeOf(q.to); if (!p) return null;
  const ids = [q.a, q.b].map((v) => String(v || ''));
  if (!ids.every((id) => /^[0-9a-f]{10}$/.test(id))) return null;
  const pos = [q.apos, q.bpos].map((v) => { const m = /^\s*(-?\d{1,2}(?:\.\d{1,8})?)\s*,\s*(-?\d{1,3}(?:\.\d{1,8})?)\s*$/.exec(String(v || '')); return m ? [Number(m[1]), Number(m[2])] : null; });
  return keyOf(ids[0], ids[1], p[1], pos);
}
function shared(q) {
  const key = keyFromQuery(q), e = key && readShares()[key];
  if (!e) return { error: 'not shared' };
  return { ...e.data, key, video: fs.existsSync(vfile(key)) };
}
function sharedVideo(q) { const key = keyFromQuery(q); return key && readShares()[key] && fs.existsSync(vfile(key)) ? vfile(key) : null; }

// ---- the recording, made here on the server (trip-rec.js): one at a time, at low priority, a few waiting at most ----
// POST makes a job, GET tells how far it is, then the MP4 is fetched. Files are kept a day.
const VDIR = path.join(__dirname, '..', 'cache', 'trip-videos');
const jobs = new Map(), queue = []; let running = null;
const SHAPE = /^\d{1,2}(?:\.\d{1,2})?:\d{1,2}(?:\.\d{1,2})?$/;
function sweep() {
  const old = Date.now() - 24 * 3600e3;
  for (const [id, j] of jobs) if (j.t < old) { jobs.delete(id); try { fs.unlinkSync(j.out); } catch (e) { /* gone */ } }
  try { for (const f of fs.readdirSync(VDIR)) { const p = path.join(VDIR, f); if (fs.statSync(p).mtimeMs < old) fs.unlinkSync(p); } } catch (e) { /* no folder yet */ }
}
async function video(body) {
  const b = body || {}, q = { a: String(b.a || ''), b: String(b.b || ''), to: String(b.to || '双子塔') };
  if (b.apos) q.apos = String(b.apos); if (b.bpos) q.bpos = String(b.bpos);
  const d = await trip(q);   // the numbers first: a wrong id or place is told now, and the routes are ready for the page
  if (d.error) return d;
  sweep();
  if (queue.length >= 3) return { error: 'busy' };
  const id = crypto.randomBytes(6).toString('hex');
  const job = { id, key: d.key, share: { q: { a: q.a, b: q.b, to: d.to.name, apos: q.apos, bpos: q.bpos }, data: pub(d) }, t: Date.now(), state: 'queued', p: 0, out: path.join(VDIR, id + '.mp4'),
    opt: { q, shape: SHAPE.test(b.shape || '') ? b.shape : '1:1', width: Number(b.width) || 720, bg: /^[0-9a-f]{6}$/i.test(b.bg || '') ? b.bg : undefined } };
  jobs.set(id, job); queue.push(job); next();
  for (const h of d.homes) { if (h.car) delete h.car.line; if (h.foot) delete h.foot.line; }
  return { job: id, state: job.state, trip: d };
}
function next() {
  if (running || !queue.length) return;
  const j = running = queue.shift(); j.state = 'running';
  const arg = JSON.stringify({ ...j.opt, out: j.out, port: Number(process.env.PORT) || 3000 });
  const c = spawn('nice', ['-n', '15', process.execPath, path.join(__dirname, 'trip-rec.js'), arg], { env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  c.stdout.on('data', (x) => { const m = /p (\d+)\s*$/.exec(String(x).trim()); if (m) j.p = Number(m[1]); });
  c.stderr.on('data', (x) => { err = (err + x).slice(-400); });
  const kill = setTimeout(() => c.kill('SIGKILL'), 15 * 60e3);
  c.on('close', (code) => {
    clearTimeout(kill);
    if (code === 0 && fs.existsSync(j.out)) {
      j.state = 'done'; j.p = 100;
      // kept for the share link: one per pair + place, the new one replaces the old
      try {
        fs.mkdirSync(VSTORE, { recursive: true }); fs.copyFileSync(j.out, vfile(j.key) + '.tmp'); fs.renameSync(vfile(j.key) + '.tmp', vfile(j.key));
        const sh = readShares(); sh[j.key] = { ...j.share, t: Date.now() }; writeShares();
      } catch (e) { console.warn('trip video keep failed:', e.message); }
    } else { j.state = 'fail'; j.err = err.trim().split('\n').pop() || 'code ' + code; console.warn('trip video failed:', j.err); }
    running = null; next();
  });
}
function status(id) {
  const j = jobs.get(String(id || ''));
  if (!j) return { error: 'job' };
  return { job: j.id, state: j.state, progress: j.p, waiting: j.state === 'queued' ? queue.indexOf(j) + (running ? 1 : 0) : undefined, error: j.err || undefined };
}
const file = (id) => { const j = jobs.get(String(id || '')); return j && j.state === 'done' ? j.out : null; };

module.exports = { keyOk, trip, find, placeOf, video, status, file, share, shared, sharedVideo };
