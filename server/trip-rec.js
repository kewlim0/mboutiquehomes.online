// 路程对比的录影 (run by trip.js as a child process, one at a time, low priority): opens /explore/admin/trip on this
// server in a headless Chrome, steps through the animation frame by frame and pipes the frames to ffmpeg -> MP4.
// Frame by frame, so a slow server makes a slower recording, never a jerky one.
//   node server/trip-rec.js '<json: {q, shape, width, bg, out, port}>'   -> prints "p <0-100>" lines, then "ok"
// playwright-core lives outside the app (TRIP_PW, default /opt/trip-rec/node_modules/playwright-core), so the app's own
// packages stay as they are; the browser is the server's Google Chrome (TRIP_CHROME).
'use strict';
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');

const job = JSON.parse(process.argv[2] || '{}');
const PW = process.env.TRIP_PW || '/opt/trip-rec/node_modules/playwright-core';
const CHROME = process.env.TRIP_CHROME || '/usr/bin/google-chrome';
const FPS = 30, HOLD = 1.5;

(async () => {
  const { chromium } = require(PW);
  const sh = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(job.shape || '1:1') || [0, 1, 1], r = sh[1] / sh[2];
  const W = Math.round(Math.min(1080, Math.max(320, Number(job.width) || 720)) / 4) * 4, H = Math.round(W / r / 4) * 4;
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage({ viewport: { width: W / 2, height: H / 2 }, deviceScaleFactor: 2 });
    page.on('pageerror', (e) => console.error('page:', e.message));
    await page.addInitScript((k) => { window.TRIP_KEY = k; }, process.env.TRIP_KEY || '');   // the page's own API calls only
    const u = new URLSearchParams({ rec: '1', ...job.q, shape: sh[1] + ':' + sh[2], ...(job.bg ? { bg: job.bg } : {}) });
    await page.goto(`http://127.0.0.1:${job.port || 3000}/explore/admin/trip?${u}`, { waitUntil: 'load', timeout: 60000 });
    await page.evaluate(() => window.TRIP.ready);
    await page.waitForTimeout(800);   // the last map tiles
    const dur = await page.evaluate(() => window.TRIP.dur), n = Math.ceil((dur + HOLD) * FPS);
    fs.mkdirSync(path.dirname(job.out), { recursive: true });
    const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
      '-vf', `scale=${W}:${H}:flags=lanczos,format=yuv420p`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-r', String(FPS), '-movflags', '+faststart', job.out + '.part.mp4'],
    { stdio: ['pipe', 'ignore', 'inherit'] });
    const done = new Promise((ok, bad) => ff.on('close', (c) => (c === 0 ? ok() : bad(new Error('ffmpeg ' + c)))));
    for (let f = 0; f < n; f++) {
      await page.evaluate((t) => window.TRIP.seek(t), Math.min(f / FPS, dur));
      const jpg = await page.screenshot({ type: 'jpeg', quality: 92 });
      if (!ff.stdin.write(jpg)) await new Promise((ok) => ff.stdin.once('drain', ok));
      if (f % 15 === 0) console.log('p ' + Math.round(f / n * 100));
    }
    ff.stdin.end(); await done;
    fs.renameSync(job.out + '.part.mp4', job.out);
    console.log('ok');
  } finally { await browser.close(); }
})().catch((e) => { console.error('fail: ' + e.message); try { fs.unlinkSync(job.out + '.part.mp4'); } catch (x) { /* none */ } process.exit(1); });
