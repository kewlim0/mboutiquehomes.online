// 每日对比 (admin only): a landed house against a big condo at about the same price.
// The deck of the day comes from the Explore listings; a pair both swiped right is kept in DIR/duel-matches.json.
// Admin only, so the rough (not exact) positions may be used for distances; nothing here reaches the public page.
const fs = require('fs');
const path = require('path');
const explore = require('./explore');

const DIR = process.env.STATS_DIR || path.join(__dirname, '..', 'stats-data');
const FILE = path.join(DIR, 'duel-matches.json');

const HIGH = /condominium|service residence|apartment|serviced|duplex|penthouse|soho|flat/i;
const LANDED = /house|villa|bungalow|terrace|semi-d|link|cluster|townhouse|detached/i;
const BIG = 1800;            // 大平层: 1,800 sqft and up
const myDay = (t) => new Date(t + 8 * 3600e3).toISOString().slice(0, 10);
const bedsN = (b) => (String(b || '').match(/\d+/g) || []).reduce((s, n) => s + Number(n), 0);
// the same order all day, a new order tomorrow
const seeded = (day, id) => { let h = 2166136261; for (const c of day + id) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };

const card = (x) => ({ id: x.id, area: x.area, project: x.project, price: x.price, beds: x.beds, baths: x.baths, sqft: x.sqft, type: x.type, furnish: x.furnish,
  photo: x.photo, photos: x.photos && x.photos.length ? x.photos : (x.photo ? [x.photo] : []), posted: x.posted, emb: x.emb || undefined,
  lat: x.lat, lng: x.lng, exact: !!x.exact });

function deck(q) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(q.day || '') ? q.day : myDay(Date.now());
  const lo = Math.max(0, parseInt(q.min, 10) || 0), hi = parseInt(q.max, 10) || Infinity;
  const AREAS = ['klcc', 'montkiara', 'ampang', 'bukittunku', 'damansara', 'kepong', 'desaparkcity'], area = AREAS.includes(q.area) ? q.area : '';
  // a chosen area: both the house and the condo are in it
  const all = explore.get().items.filter((x) => x.kind === 'sale' && !x.com && x.photo && x.price > 0 && (!area || x.area === area));
  const houses = all.filter((x) => LANDED.test(x.type) && !/land/i.test(x.type) && bedsN(x.beds) >= 2 && x.price >= Math.max(800000, lo) && x.price <= Math.min(12e6, hi));
  const condos = all.filter((x) => HIGH.test(x.type) && x.sqft >= BIG && x.price >= lo && x.price <= hi);
  // two decks, each on its own: a swipe on one never changes the other. The same order all day, a new order tomorrow.
  const deal = (list, n) => {
    const seen = new Set(), out = [];
    for (const x of list.map((x) => ({ x, r: seeded(day, x.id) })).sort((a, b) => a.r - b.r).map((o) => o.x)) {
      const k = x.project + '|' + x.price + '|' + x.sqft; if (seen.has(k)) continue; seen.add(k);
      out.push(card(x)); if (out.length >= n) break;
    }
    return out;
  };
  return { day, area, houses: deal(houses, 60), condos: deal(condos, 60) };
}

function readMatches() { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return []; } }
function matches() {
  const items = new Map(explore.get().items.map((x) => [x.id, x]));
  return { matches: readMatches().map((m) => ({ ...m, house: items.has(m.a) ? card(items.get(m.a)) : m.house, condo: items.has(m.b) ? card(items.get(m.b)) : m.condo, gone: !items.has(m.a) || !items.has(m.b) || undefined })) };
}
function save(body) {
  const id = (v) => (/^[0-9a-f]{10}$/.test(String(v || '')) ? String(v) : '');
  const a = id(body && body.a), b = id(body && body.b);
  const items = new Map(explore.get().items.map((x) => [x.id, x]));
  if (!a || !b || !items.has(a) || !items.has(b)) return { error: '房源不存在' };
  const list = readMatches().filter((m) => !(m.a === a && m.b === b));
  // a copy of both cards stays with the pair, so it can still be shown after the listings are gone
  list.unshift({ a, b, t: Date.now(), house: card(items.get(a)), condo: card(items.get(b)) });
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(list.slice(0, 300)));
  fs.renameSync(FILE + '.tmp', FILE);
  return { ok: true };
}
function remove(body) {
  const list = readMatches(), next = list.filter((m) => !(m.a === (body && body.a) && m.b === (body && body.b)));
  if (next.length !== list.length) { fs.writeFileSync(FILE + '.tmp', JSON.stringify(next)); fs.renameSync(FILE + '.tmp', FILE); }
  return { ok: true };
}

module.exports = { deck, matches, save, remove };
