// Public listing data for /CH/explore (the Chinese "find a home" page with a map).
//
// The listings come from the files the qdconnect digest keeps on the same server
// (listing_log.jsonl and geo_cache.json). Only what a visitor may see is passed on:
// NOT the source link, NOT the agent / agency name, NOT the original listing id (a hash is used instead),
// NOT the street address. Co-broke details stay in the private files.
// The photo address is passed on (the visitor's own browser loads it); it only reaches the visitor with the listing, never in the map pins.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const DATA_DIR = process.env.EXPLORE_DATA_DIR || '/var/www/qdconnect';
const KEEP_DAYS = 90;
const CACHE_MS = 5 * 60 * 1000;
const AREA = { klcc: 'KLCC', montkiara: 'Mont Kiara', ampang: 'Ampang', bukittunku: 'Bukit Tunku', damansara: 'Damansara Heights', kepong: 'Kepong', desaparkcity: 'Desa ParkCity' };
// a coordinate outside its area's box is a wrong geocoding match: the listing stays in the list but gets no map pin
const BOX = { klcc: [3.130, 3.175, 101.685, 101.735], montkiara: [3.145, 3.195, 101.625, 101.675], ampang: [3.100, 3.200, 101.715, 101.800], bukittunku: [3.155, 3.185, 101.668, 101.692], damansara: [3.130, 3.172, 101.640, 101.682], kepong: [3.170, 3.250, 101.590, 101.670], desaparkcity: [3.176, 3.198, 101.616, 101.648] };
const inBox = (area, g) => { const b = BOX[area]; return !!(g && b && g.lat >= b[0] && g.lat <= b[1] && g.lng >= b[2] && g.lng <= b[3]); };

const AREA_ZH = { klcc: '城中城', montkiara: '满家乐', ampang: '安邦', bukittunku: '东姑山 kenny hills', damansara: '白沙罗高原', kepong: '甲洞', desaparkcity: '白沙罗花园城 desa parkcity' };
let cache = { at: 0, body: null };

function readJsonl(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
  } catch (e) { return []; }
}
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return {}; }
}
const num = (s) => { const m = /[\d,]+(?:\.\d+)?/.exec(String(s || '')); return m ? Number(m[0].replace(/,/g, '')) : 0; };
const project = (title) => { const p = String(title || '').split(',').map((t) => t.trim()); return /^(office|retail|shop|soho)( (space|lot|unit|suite))?s?$/i.test(p[0]) && p[1] ? p[1] : p[0]; };   // 'Office, Retail @ KL Trillion' -> the second part
// condos the geocoder put on the middle of KLCC; positions from OpenStreetMap (SO Sofitel is in Oxley Towers)
// 使馆区 (Embassy Row): the part of the Ampang area inside Kuala Lumpur (west of the KL / Selangor line). Listings there still count as Ampang, they are only marked.
const EMB = [[101.73515, 3.16565], [101.73513, 3.16442], [101.73585, 3.1648], [101.73823, 3.16477], [101.73955, 3.16436], [101.73962, 3.16249], [101.73998, 3.16221], [101.74652, 3.16226], [101.74821, 3.1618], [101.74838, 3.16214], [101.74978, 3.1606], [101.75093, 3.16045], [101.74906, 3.15861], [101.74913, 3.15828], [101.75035, 3.15761], [101.74816, 3.15344], [101.74716, 3.15366], [101.74678, 3.14958], [101.74068, 3.15087], [101.7406, 3.14858], [101.74165, 3.1484], [101.7389, 3.14453], [101.7404, 3.14355], [101.73956, 3.14179], [101.73627, 3.13887], [101.73508, 3.13573], [101.73597, 3.13867], [101.73857, 3.14209], [101.73877, 3.14335], [101.73829, 3.1446], [101.7375, 3.14542], [101.73372, 3.14776], [101.73228, 3.15103], [101.73102, 3.15209], [101.72922, 3.15256], [101.72634, 3.15191], [101.72436, 3.1521], [101.72409, 3.15413], [101.72342, 3.15538], [101.7222, 3.15695], [101.72016, 3.15826], [101.71945, 3.15934], [101.71976, 3.16059], [101.72148, 3.1616], [101.72238, 3.16173], [101.72454, 3.16093], [101.72598, 3.16095], [101.72976, 3.16351], [101.73264, 3.16429], [101.73515, 3.16565]];
const inPoly = (lng, lat, ring) => { let c = false; for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) { const [xi, yi] = ring[i], [xj, yj] = ring[j]; if ((yi > lat) !== (yj > lat) && lng < (xj - xi) * (lat - yi) / (yj - yi) + xi) c = !c; } return c; };
const PLACE = { 'klcc|so sofitel kuala lumpur residences': { lat: 3.158832, lng: 101.7154643 }, 'klcc|quill residence': { lat: 3.1597449, lng: 101.6991965 } };
const keyOf = (area, proj) => `${area}|${proj.toLowerCase().split(/\s+/).join(' ')}`;

const PHOTO = /^https:\/\/[a-z0-9.-]*pgimgs\.com\//i;
function build() {
  const geo = readJson(path.join(DATA_DIR, 'geo_cache.json'));
  const cutoff = Date.now() / 1000 - KEEP_DAYS * 86400;
  const seen = new Set();
  const items = [];
  for (const r of readJsonl(path.join(DATA_DIR, 'listing_log.jsonl'))) {
    if (!AREA[r.area] || (r.kind !== 'rent' && r.kind !== 'sale')) continue;
    if ((r.seen_at || 0) < cutoff) continue;
    const price = num(r.price);
    if (!price) continue;
    const id = crypto.createHash('sha1').update('mbh-explore|' + r.id).digest('hex').slice(0, 10);
    if (seen.has(id)) continue;
    seen.add(id);
    const proj = project(r.title);
    const g = PLACE[keyOf(r.area, proj)] || geo[keyOf(r.area, proj)];
    items.push({
      id, kind: r.kind, com: r.cat === 'commercial', area: r.area, project: proj, price,
      beds: String(r.beds || ''), baths: String(r.baths || ''), sqft: num(r.size),
      type: String(r.type || ''), furnish: String(r.furnish || ''),
      photo: PHOTO.test(r.photo || '') ? r.photo : '',
      photos: (Array.isArray(r.photos) ? r.photos : []).filter((u) => PHOTO.test(u)).slice(0, 7),
      lat: inBox(r.area, g) ? g.lat : null, lng: inBox(r.area, g) ? g.lng : null, exact: !!(inBox(r.area, g) && !g.approx),
      emb: r.area === 'ampang' && inBox(r.area, g) && inPoly(g.lng, g.lat, EMB),
      seen: r.seen_at || 0,
      posted: Number(r.posted) || r.seen_at || 0,
    });
  }
  items.sort((a, b) => b.seen - a.seen);
  return { updated: Date.now(), count: items.length, areas: AREA, items };
}

function fresh() {
  if (!cache.body || Date.now() - cache.at > CACHE_MS) cache = { at: Date.now(), body: build() };
  return cache.body;
}
const get = () => fresh();
const refresh = () => { cache = { at: 0, body: null }; };   // after a listing was added by hand

// ---- the page asks for small pieces (a screen of listings, the map pins, one project), never the whole list ----
const FURS = ['Fully Furnished', 'Partially Furnished', 'Unfurnished', 'Fully Fitted', 'Partially Fitted', 'Bare'];
const bedsN = (b) => { const m = /\d+/.exec(b || ''); return m ? Number(m[0]) : 0; };
function parseFilter(q) {
  const one = (v, list, d) => (list.includes(v) ? v : d);
  return {
    com: q.cat === 'com',          // homes unless commercial is asked for
    kind: one(q.kind, ['rent', 'sale'], 'all'),
    area: one(q.area, Object.keys(AREA), 'all'),
    price: /^[rs]?\d+-\d+$/.test(q.price || '') ? q.price : 'all',
    beds: ((b) => (b.length ? b : 'all'))(['0', '1', '2', '3', '4', '5'].filter((v) => String(q.beds || '').split(',').includes(v))),      // "1,3" = 1 or 3 bedrooms, 5 = five or more
    fur: one(q.fur, FURS, 'all'),
    sort: one(q.sort, ['low', 'high'], 'new'),
    q: String(q.q || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 40),
    baths: one(q.baths, ['1', '2', '3', '4'], 'all'),
    days: one(q.days, ['1', '3', '7', '30', '60'], 'all'),
    pmin: Math.max(0, parseInt(q.pmin, 10) || 0),
    pmax: Math.max(0, parseInt(q.pmax, 10) || 0),
  };
}
function matches(x, f) {
  if (x.com !== f.com) return false;
  if (f.kind !== 'all' && x.kind !== f.kind) return false;
  if (f.area !== 'all' && x.area !== f.area) return false;
  if (f.beds !== 'all') { const n = bedsN(x.beds); if (!f.beds.includes(String(Math.min(n, 5)))) return false; }
  if (f.fur !== 'all' && x.furnish !== f.fur) return false;
  if (f.baths !== 'all') { const n = bedsN(x.baths); if (f.baths === '4' ? n < 4 : n !== Number(f.baths)) return false; }
  if (f.days !== 'all' && x.seen < Date.now() / 1000 - Number(f.days) * 86400) return false;
  if (f.pmin && x.price < f.pmin) return false;
  if (f.pmax && x.price > f.pmax) return false;
  if (f.q) {
    const hay = (x.project + ' ' + AREA[x.area] + ' ' + (AREA_ZH[x.area] || '') + (x.emb ? ' 使馆区 embassy' : '')).toLowerCase();
    if (!f.q.split(' ').every((w) => hay.includes(w))) return false;
  }
  if (f.price !== 'all') {
    let p = f.price;
    if (p[0] === 'r' || p[0] === 's') { if (x.kind !== (p[0] === 'r' ? 'rent' : 'sale')) return false; p = p.slice(1); }
    const [lo, hi] = p.split('-').map(Number);
    if (x.price < lo || x.price >= hi) return false;
  }
  return true;
}
const pub = (x) => ({ id: x.id, kind: x.kind, area: x.area, project: x.project, price: x.price, beds: x.beds, baths: x.baths, sqft: x.sqft,
  type: x.type, furnish: x.furnish, photo: x.photo, photos: x.photos.length > 1 ? x.photos : undefined, posted: x.posted, emb: x.emb || undefined, lat: x.exact ? x.lat : null, lng: x.exact ? x.lng : null });
const num2 = (v, d, max) => Math.max(0, Math.min(max, parseInt(v, 10) || d));

function list(q) {
  const data = fresh(), f = parseFilter(q);
  const a = data.items.filter((x) => matches(x, f));
  if (f.sort === 'low') a.sort((p, r) => p.price - r.price);
  else if (f.sort === 'high') a.sort((p, r) => r.price - p.price);
  const off = num2(q.offset, 0, 100000), lim = num2(q.limit, 24, 60) || 24;
  return { all: data.items.filter((x) => x.com === f.com).length, total: a.length, items: a.slice(off, off + lim).map(pub) };
}
// one entry per project on the map: [project, area, lat, lng, lowest price, how many, 'r' | 's' | 'm']
function pins(q) {
  const data = fresh(), f = parseFilter(q), g = new Map(), areas = {};
  const noArea = { ...f, area: 'all' };
  let n = 0;
  for (const x of data.items) {
    if (!x.exact) continue;
    if (matches(x, noArea)) { const a = areas[x.area] || (areas[x.area] = { r: 0, s: 0 }); a[x.kind === 'rent' ? 'r' : 's']++; }
    if (!matches(x, f)) continue;
    n++;
    const k = x.area + '|' + x.project;
    const e = g.get(k) || { p: x.project, a: x.area, la: x.lat, ln: x.lng, lo: x.price, n: 0, r: 0, s: 0, ph: '', hi: x.price, bd: null, sq: null };
    if (!e.ph && x.photo) e.ph = x.photo;
    e.n++; e[x.kind === 'rent' ? 'r' : 's']++; if (x.price < e.lo) e.lo = x.price;
    if (x.price > e.hi) e.hi = x.price;
    if (x.kind === 'sale' && x.sqft > 0) { e._ps = (e._ps || 0) + x.price / x.sqft; e._pn = (e._pn || 0) + 1; }
    if (x.beds) { const b = bedsN(x.beds); e.bd = e.bd ? [Math.min(e.bd[0], b), Math.max(e.bd[1], b)] : [b, b]; }
    if (x.sqft > 0) e.sq = e.sq ? [Math.min(e.sq[0], x.sqft), Math.max(e.sq[1], x.sqft)] : [x.sqft, x.sqft];
    g.set(k, e);
  }
  return { n, areas, pins: [...g.values()].map((e) => { const { _ps, _pn, ...r } = e; if (_pn) r.ps = Math.round(_ps / _pn); return r; }) };
}
const ZH_FUR = { 'Fully Furnished': '全家具', 'Partially Furnished': '部分家具', 'Unfurnished': '无家具', 'Fully Fitted': '全装修', 'Partially Fitted': '部分装修', 'Bare': '毛坯' };
const ZH_TYPE = { 'Condominium': '公寓', 'Service Residence': '服务式公寓', 'Apartment': '公寓', 'Semi-Detached House': '半独立屋', '2-storey Terraced House': '排屋', 'Residential Land': '住宅地', 'Office': '办公室', 'Shop': '店铺', 'Retail Space': '零售店面', 'Hotel / Resort': '酒店', 'Commercial Land': '商业地' };
function group(q) {
  const data = fresh(); q = { ...q };
  const area = [].concat(q.area)[0], project = [].concat(q.project)[0];
  let bmin = 0, anyFur = false;
  const bm = /^(\d)\+$/.exec(String([].concat(q.beds || '')[0])); if (bm) { bmin = Number(bm[1]); delete q.beds; }   // "3+" = 3 bedrooms or more
  if ([].concat(q.fur || '')[0] === 'any') { anyFur = true; delete q.fur; }                                          // furnished = full or partial
  const f = parseFilter({ ...q, q: '' }), kind = f.kind;
  const kw = String([].concat(q.kw || '')[0]).toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 40).split(' ').filter(Boolean);
  const base = data.items.filter((x) => x.area === area && x.project === project && matches(x, { ...f, kind: 'all' })
    && (!bmin || bedsN(x.beds) >= bmin) && (!anyFur || /^(Fully|Partially) F/.test(x.furnish))
    && (!kw.length || (() => {
      const hay = [x.beds + '房', x.beds === '0' ? 'studio' : '', x.baths + '卫', x.sqft, x.price, x.type, ZH_TYPE[x.type] || '', x.furnish, ZH_FUR[x.furnish] || '', x.kind === 'rent' ? '出租 租 月租 rent' : '出售 售 sale'].join(' ').toLowerCase();
      return kw.every((w) => hay.includes(w));
    })()));
  const counts = { all: base.length, rent: base.filter((x) => x.kind === 'rent').length, sale: base.filter((x) => x.kind === 'sale').length };
  const items = (kind === 'all' ? base : base.filter((x) => x.kind === kind)).slice();
  items.sort(f.sort === 'low' ? (p, r) => p.price - r.price : f.sort === 'high' ? (p, r) => r.price - p.price : (p, r) => (r.posted || r.seen) - (p.posted || p.seen));
  const off = num2(q.offset, 0, 5000), lim = num2(q.limit, 40, 60) || 40;
  return { total: items.length, counts, items: items.slice(off, off + lim).map(pub) };
}

// small JSON answer, compressed when it is big enough and the browser accepts it
function send(req, res, body) {
  const json = Buffer.from(JSON.stringify(body));
  res.set('Cache-Control', 'public, max-age=120').set('Vary', 'Accept-Encoding').type('application/json');
  if (json.length > 1500 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    return zlib.gzip(json, { level: 6 }, (err, gz) => (err ? res.send(json) : res.set('Content-Encoding', 'gzip').send(gz)));
  }
  return res.send(json);
}

// ---- the way from a condo to a well-known place, by car and on foot ----
// Asked for by name only (a condo we list, a place in places.js), so this cannot be used as a free routing service.
// openrouteservice with the key the qdconnect map already uses; without it or when it fails, the OpenStreetMap routing server.
// Answers are kept on disk: roads hardly change, and the daily allowance is shared with the qdconnect map.
const PLACES = require('./places');
const ORS_KEY_FILE = path.join(DATA_DIR, 'ors_key.txt');
const ROUTE_FILE = process.env.EXPLORE_ROUTE_CACHE || path.join(__dirname, '..', 'cache', 'explore-routes.json');
const ORS_PER_DAY = 800, ASK_PER_10MIN = 60;
let routes = null, saveT = 0, orsDay = '', orsN = 0;
const pending = new Map(), askers = new Map();
const five = (v) => Number(v.toFixed(5));
function saveRoutes() {
  if (saveT) return;
  saveT = setTimeout(() => {
    saveT = 0;
    try { fs.mkdirSync(path.dirname(ROUTE_FILE), { recursive: true }); fs.writeFileSync(ROUTE_FILE + '.tmp', JSON.stringify(routes)); fs.renameSync(ROUTE_FILE + '.tmp', ROUTE_FILE); } catch (e) { console.warn('explore routes not saved:', e.message); }
  }, 3000);
  saveT.unref();
}
// the road starts a little away from the building: that last stretch is counted too, at walking pace (or a car park's crawl)
const metres = (a, b) => Math.hypot((a[1] - b[1]) * 110570, (a[0] - b[0]) * 111150);
function whole(mode, a, b, s, m, line) {
  const gap = line.length ? metres(a, line[0]) + metres(b, line[line.length - 1]) : 0;
  return { s: Math.round(s + gap / (mode === 'car' ? 3 : 1.25)), m: Math.round(m + gap), line };
}
async function leg(mode, a, b) {      // a, b = [lng, lat] -> { s, m, line }
  let key = ''; try { key = fs.readFileSync(ORS_KEY_FILE, 'utf8').trim(); } catch (e) { /* no key here */ }
  const day = new Date().toISOString().slice(0, 10); if (day !== orsDay) { orsDay = day; orsN = 0; }
  const line = (c) => c.map((p) => [five(p[0]), five(p[1])]);
  if (key && orsN < ORS_PER_DAY) {
    orsN++;
    try {
      const r = await fetch(`https://api.heigit.org/openrouteservice/v2/directions/${mode === 'car' ? 'driving-car' : 'foot-walking'}/geojson`, { method: 'POST', signal: AbortSignal.timeout(9000), headers: { Authorization: key, 'Content-Type': 'application/json' }, body: JSON.stringify({ coordinates: [a, b], instructions: false }) });
      if (r.ok) { const f = (await r.json()).features[0]; return whole(mode, a, b, f.properties.summary.duration || 0, f.properties.summary.distance || 0, line(f.geometry.coordinates)); }
    } catch (e) { /* try the other one */ }
  }
  const r = await fetch(`https://routing.openstreetmap.de/routed-${mode}/route/v1/driving/${a.join(',')};${b.join(',')}?overview=full&geometries=geojson`, { signal: AbortSignal.timeout(9000), headers: { 'User-Agent': 'explore-route/1.0' } });
  if (!r.ok) throw new Error('routing ' + r.status);
  const o = (await r.json()).routes[0];
  return whole(mode, a, b, o.duration, o.distance, line(o.geometry.coordinates));
}
async function route(q, ip) {
  const area = String([].concat(q.area || '')[0]), proj = String([].concat(q.project || '')[0]), name = String([].concat(q.place || '')[0]);
  const x = fresh().items.find((i) => i.area === area && i.project === proj && i.exact), p = PLACES.find((i) => i[1] === name);
  if (!x || !p) return { error: 'not found' };
  return routeAt([five(x.lng), five(x.lat)], placeEnd(p), String(ip || ''));
}
// where a route to a place ends: its entrance when we know it
const placeEnd = (p) => (p[5] ? [p[5][1], p[5][0]] : [p[4], p[3]]);
// a, b = [lng, lat]; ip = null for the admin (no allowance per visitor)
function routeAt(a, b, ip) {
  if (!routes) routes = readJson(ROUTE_FILE);
  a = [five(a[0]), five(a[1])]; const k = a + '>' + b;
  if (routes[k]) return Promise.resolve(routes[k]);
  if (pending.has(k)) return pending.get(k);
  if (ip != null) {
    const now = Date.now(), t = (askers.get(ip) || []).filter((v) => now - v < 600000);
    if (t.length >= ASK_PER_10MIN) return Promise.resolve({ error: 'busy' });
    t.push(now); askers.set(ip, t); if (askers.size > 5000) askers.clear();
  }
  const job = Promise.all(['car', 'foot'].map((m) => leg(m, a, b).catch(() => null))).then(([car, foot]) => {
    if (car && foot) { routes[k] = { car, foot }; saveRoutes(); }
    return car || foot ? { car, foot } : { error: 'no route' };
  }).finally(() => pending.delete(k));
  pending.set(k, job);
  return job;
}
const places = () => ({ places: PLACES });

// one listing by its public number (the hash above, never the original id): for a shared link
function item(id) {
  const x = /^[0-9a-f]{10}$/.test(String(id || '')) && fresh().items.find((i) => i.id === id);
  return x ? { item: { ...pub(x), com: x.com || undefined } } : { gone: true };
}
// the area in a listing's link: malaianjiashouji.com/<area>/<number>
const SLUG = { klcc: 'klcc', montkiara: 'mont-kiara', ampang: 'ampang', bukittunku: 'bukit-tunku', damansara: 'damansara-heights', kepong: 'kepong', desaparkcity: 'desa-parkcity' };
// ---- for search engines: the home page and every listing page, newest first (one file, well under the 50,000 limit) ----
function sitemap() {
  const day = (t) => new Date((t || Date.now() / 1000) * 1000).toISOString().slice(0, 10);
  const items = get().items.filter((x) => SLUG[x.area]);
  const urls = [`<url><loc>https://malaianjiashouji.com/</loc><lastmod>${day(items[0] && items[0].seen)}</lastmod></url>`]
    .concat(Object.values(SLUG).map((s) => `<url><loc>https://malaianjiashouji.com/${s}</loc><lastmod>${day(items[0] && items[0].seen)}</lastmod></url>`))
    .concat(items.map((x) => `<url><loc>https://malaianjiashouji.com/${SLUG[x.area]}/${x.id}</loc><lastmod>${day(x.seen)}</lastmod></url>`));
  // the English copies (/en/...); one sitemap holds at most 50,000 addresses, so English listings stop short of that
  const en = [`<url><loc>https://malaianjiashouji.com/en</loc><lastmod>${day(items[0] && items[0].seen)}</lastmod></url>`]
    .concat(Object.values(SLUG).map((s) => `<url><loc>https://malaianjiashouji.com/en/${s}</loc><lastmod>${day(items[0] && items[0].seen)}</lastmod></url>`))
    .concat(items.map((x) => `<url><loc>https://malaianjiashouji.com/en/${SLUG[x.area]}/${x.id}</loc><lastmod>${day(x.seen)}</lastmod></url>`));
  urls.push(...en.slice(0, Math.max(0, 49000 - urls.length)));
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
}

module.exports = { get, refresh, build, list, pins, group, send, places, route, routeAt, placeEnd, item, SLUG, sitemap };
