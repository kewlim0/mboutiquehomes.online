#!/usr/bin/env node
// Makes the English page of malaianjiashouji.com (public/explore/index.en.html, served at /en) from the Chinese page
// public/explore/index.html: same page, same code, only the words change (and prices show RM alone: the page hides the
// RMB figures itself when <html lang="en">). Run it after every change to index.html:
//   node scripts/make-explore-en.js
// Every text below must still be found in index.html, or the script stops and says which one; Chinese left in the
// English page outside the allowed places is listed, so nothing is missed when the Chinese page gets new words.
const fs = require('fs');
const path = require('path');
const T = require('./explore-en-words');

const dir = path.join(__dirname, '..', 'public', 'explore');
let html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
const missing = [];
for (const [zh, en] of T) {
  if (!html.includes(zh)) { missing.push(zh); continue; }
  html = html.split(zh).join(en);
}
if (missing.length) {
  console.error('Not found in index.html (the Chinese page changed; update scripts/explore-en-words.js):');
  for (const m of missing) console.error('  ' + m.slice(0, 140));
  process.exit(1);
}
// Chinese that may stay: comments, words only searched (not shown), statistics labels, the brand in the data block
const left = html.split('\n').map((l, i) => [i + 1, l]).filter(([, l]) => /[\u4e00-\u9fff]/.test(l
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/ .*$/, '').replace(/<!--[\s\S]*?-->/g, '')
  .replace(/"zh":"[^"]*"/g, '').replace(/track\([^)]*\)/g, '').replace(/"alternateName":\[[^\]]*\]|"name":"马来安家手记"/g, '')
  .replace(/const PLACE_OF = [^;]*;/g, '').replace(/HOT = \[[^\]]*\]/g, '')
  .replace(/\/预约\|Book\//g, '').replace(/'[^']*': '[^'\u4e00-\u9fff]*'/g, '').replace('>中 / <b>EN', '').replace(/replace\('(地铁站|轻轨站|单轨站)'/g, '')));
if (left.length) {
  console.error('Chinese still on the English page:');
  for (const [n, l] of left) console.error('  ' + n + ': ' + (l.match(/.{0,50}[\u4e00-\u9fff]+.{0,30}/) || [l])[0]);
  process.exit(1);
}
fs.writeFileSync(path.join(dir, 'index.en.html'), html);
console.log('public/explore/index.en.html written (' + T.length + ' texts)');
