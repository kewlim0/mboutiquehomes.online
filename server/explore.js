// Public listing data for /CH/explore (the Chinese "find a home" page with a map).
//
// The listings come from the files the qdconnect digest keeps on the same server
// (listing_log.jsonl and geo_cache.json). Only what a visitor may see is passed on:
// NOT the source link, NOT the agent / agency name, NOT the photo, NOT the original listing id (a hash is used instead),
// NOT the street address. Co-broke details stay in the private files.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const DATA_DIR = process.env.EXPLORE_DATA_DIR || '/var/www/qdconnect';
const KEEP_DAYS = 90;
const CACHE_MS = 5 * 60 * 1000;
const AREA = { klcc: 'KLCC', montkiara: 'Mont Kiara', ampang: 'Ampang' };
// a coordinate outside its area's box is a wrong geocoding match: the listing stays in the list but gets no map pin
const BOX = { klcc: [3.130, 3.175, 101.685, 101.735], montkiara: [3.145, 3.195, 101.625, 101.675], ampang: [3.100, 3.200, 101.715, 101.800] };
const inBox = (area, g) => { const b = BOX[area]; return !!(g && b && g.lat >= b[0] && g.lat <= b[1] && g.lng >= b[2] && g.lng <= b[3]); };

let cache = { at: 0, body: null, json: null, gz: null };

function readJsonl(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
  } catch (e) { return []; }
}
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return {}; }
}
const num = (s) => { const m = /[\d,]+(?:\.\d+)?/.exec(String(s || '')); return m ? Number(m[0].replace(/,/g, '')) : 0; };
const project = (title) => String(title || '').split(',')[0].trim();
const keyOf = (area, proj) => `${area}|${proj.toLowerCase().split(/\s+/).join(' ')}`;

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
    const g = geo[keyOf(r.area, proj)];
    items.push({
      id, kind: r.kind, area: r.area, project: proj, price,
      beds: String(r.beds || ''), baths: String(r.baths || ''), sqft: num(r.size),
      type: String(r.type || ''), furnish: String(r.furnish || ''),
      lat: inBox(r.area, g) ? g.lat : null, lng: inBox(r.area, g) ? g.lng : null, exact: !!(inBox(r.area, g) && !g.approx),
      seen: r.seen_at || 0,
    });
  }
  items.sort((a, b) => b.seen - a.seen);
  return { updated: Date.now(), count: items.length, areas: AREA, items };
}

function fresh() {
  if (!cache.body || Date.now() - cache.at > CACHE_MS) {
    const body = build();
    const json = Buffer.from(JSON.stringify(body));
    cache = { at: Date.now(), body, json, gz: zlib.gzipSync(json, { level: 6 }) };   // thousands of listings: send it compressed
  }
  return cache;
}
const get = () => fresh().body;

// the JSON answer, compressed when the browser accepts it
function send(req, res) {
  const c = fresh();
  res.set('Cache-Control', 'public, max-age=300').set('Vary', 'Accept-Encoding').type('application/json');
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return res.set('Content-Encoding', 'gzip').send(c.gz);
  return res.send(c.json);
}

module.exports = { get, build, send };
