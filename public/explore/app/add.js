/* 收录房源: a card on malaianjiashouji.com/admin (signed-in admins only). Paste an iProperty listing link; the server
   reads it, adds it to our listings and answers with our own link. The admin page itself does the sign-in. */
(() => {
  const slot = document.getElementById('addSlot');
  if (!slot || slot.dataset.on) return;
  slot.dataset.on = '1';
  const css = document.createElement('style');
  css.textContent = `
#addSlot .hint{margin:0 0 10px;color:var(--mute);font-size:12.5px;line-height:1.5}
#addSlot textarea{box-sizing:border-box;width:100%;height:64px;resize:none;border:1px solid var(--line);border-radius:10px;padding:9px 10px;font:14px/1.4 inherit;font-family:inherit;color:var(--ink);background:#fff;-webkit-user-select:text;user-select:text}
#addSlot textarea:focus{outline:none;border-color:var(--gold2);box-shadow:0 0 0 3px rgba(197,160,89,.18)}
#addSlot .act{display:flex;gap:8px;margin-top:8px}
#addSlot .act button{flex:1;padding:10px;border:0;border-radius:10px;font:600 14px inherit;font-family:inherit;cursor:pointer}
#addSlot .b1{background:var(--gold);color:#fff}#addSlot .b1:disabled{opacity:.55}
#addSlot .b2{background:var(--soft);color:#6b5630}
#addSlot .prog{display:none;margin-top:12px}#addSlot .prog.on{display:block}
#addSlot .track{height:8px;border-radius:99px;background:var(--soft);overflow:hidden}
#addSlot .fill{height:100%;width:0;border-radius:99px;background:linear-gradient(90deg,var(--gold2),var(--gold));transition:width .35s ease}
#addSlot .prog.err .fill{background:#d9786f}
#addSlot .plab{display:flex;justify-content:space-between;margin-top:6px;font-size:12.5px;color:var(--mute)}
#addSlot .msg{margin-top:10px;font-size:13.5px}#addSlot .msg:empty{display:none}
#addSlot .msg.err{color:#b3261e}
#addSlot .res{margin-top:10px;padding:12px;border-radius:12px;background:var(--soft);font-size:13.5px}
#addSlot .res a{color:#8a6a2c;font-weight:600;word-break:break-all}
#addSlot .res+.res{margin-top:8px}
#addSlot .res b{font-weight:700}
#addSlot .res details{margin-top:8px}#addSlot .res summary{cursor:pointer;color:#8a6a2c;font-size:13px}
#addSlot .res ol{margin:6px 0 0;padding-left:20px;font-size:12.5px;line-height:1.7}
#addSlot .res small{display:block;margin:4px 0 8px;color:var(--mute);font-size:12.5px}`;
  document.head.appendChild(css);
  slot.innerHTML = `<h2>收录房源<small>iProperty 房源或搜索页链接</small></h2>
  <p class="hint">贴上 iProperty 单套房源链接，或搜索结果页链接（整页房源一起收录，最多连读 5 页）。读取后放进网站，给你我们自己的网址。单套约 15 秒，整页约 30 秒到 2 分钟。</p>
  <textarea placeholder="https://www.iproperty.com.my/property/…/rent-123456/"></textarea>
  <div class="act"><button type="button" class="b1">收录</button></div>
  <div class="prog" aria-hidden="true"><div class="track"><div class="fill"></div></div><div class="plab"><span class="pst"></span><span class="ppc"></span></div></div>
  <div class="msg" role="status"></div><div class="out"></div>`;

  const q = (s) => slot.querySelector(s);
  const ta = q('textarea'), go = q('.b1'), msg = q('.msg'), out = q('.out');
  const prog = q('.prog'), fill = q('.fill'), pst = q('.pst'), ppc = q('.ppc');
  /* the bar: reading the iProperty page is the long part (15 s to 1 min), so it creeps towards 80 % while it runs */
  const STEP = { start: '准备中', fetch: '正在读取 iProperty 页面', page: '读取搜索结果', place: '读取楼盘位置', save: '正在写进网站', photos: '正在保存照片' };
  let pct = 0, tick = 0, t0 = 0, step = 'start', si = 0, sn = 0, st0 = 0;
  const label = () => STEP[step] + (step === 'page' ? ` 第 ${si} 页` : step === 'place' && sn > 1 ? ` ${si}/${sn}` : '');
  const paint = (p, label) => { pct = Math.max(pct, Math.min(100, p)); fill.style.width = pct + '%'; ppc.textContent = Math.round(pct) + '%'; pst.textContent = label; };
  const target = () => {
    const secs = (Date.now() - t0) / 1000, ss = (Date.now() - st0) / 1000;
    const creep = (from, to, tau) => from + (to - from) * (1 - Math.exp(-ss / tau));
    if (step === 'save') return 88;
    if (step === 'photos') return 94;
    if (step === 'page') { const w = 50 / Math.max(sn || 2, si, 1); return creep(4 + (si - 1) * w, 4 + si * w, 8); }   // pages: up to 54 %
    if (step === 'place') { const w = 30 / Math.max(sn, 1); return creep(55 + (si - 1) * w, 55 + si * w, 8); }  // positions: up to 85 %
    return 4 + 76 * (1 - Math.exp(-secs / 14));
  };
  function progStart() {
    clearInterval(tick); pct = 0; step = 'start'; si = sn = 0; t0 = st0 = Date.now();
    prog.classList.add('on'); prog.classList.remove('err'); fill.style.transition = 'none'; paint(2, STEP.start);
    void fill.offsetWidth; fill.style.transition = '';
    tick = setInterval(() => paint(target(), label() + ' · ' + Math.round((Date.now() - t0) / 1000) + ' 秒'), 300);
  }
  function progEnd(ok) { clearInterval(tick); if (ok) paint(100, '完成'); else { prog.classList.add('err'); pst.textContent = '没有成功'; } }
  const say = (t, err) => { msg.textContent = t; msg.classList.toggle('err', !!err); };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const AREA = { klcc: 'KLCC', montkiara: 'Mont Kiara', ampang: 'Ampang', bukittunku: 'Bukit Tunku', damansara: 'Damansara Heights', kepong: '甲洞 Kepong', desaparkcity: 'Desa ParkCity' };
  const signedOut = () => { say('登录已过期，请刷新页面重新登录', true); };

  async function poll(job) {
    for (;;) {
      await new Promise((r) => setTimeout(r, 1000));
      const r = await fetch('/api/explore/admin/add/' + job, { credentials: 'same-origin' });
      if (r.status === 401) throw new Error('登录已过期，请刷新页面重新登录');
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || '查不到进度');
      if (d.step && STEP[d.step] && (d.step !== step || d.i !== si)) { step = d.step; si = d.i || 0; sn = d.n || 0; st0 = Date.now(); }
      if (d.state === 'running') continue;
      if (d.state === 'error') throw new Error(d.error);
      return d.result;
    }
  }

  const money = (n) => 'RM ' + Number(n).toLocaleString('en');
  const copyBtn = (el, url) => { el.onclick = async () => { try { await navigator.clipboard.writeText(url); el.textContent = '已复制'; } catch (err) { el.textContent = '复制不了，请长按网址'; } }; };
  function showMany(x) {
    say(x.added ? `收录好了：新收录 ${x.added} 套${x.had ? `，另有 ${x.had} 套之前已收录` : ''}` : `这 ${x.had} 套之前都已收录过`);
    out.innerHTML = x.condos.map((g, i) => `<div class="res"><div><b>${esc(g.project)}</b> · ${esc(AREA[g.area] || g.area)}</div>
  <small>${g.n} 套${g.rent ? ` · 出租 ${g.rent}` : ''}${g.sale ? ` · 出售 ${g.sale}` : ''}${g.pin ? '' : ' · 在区域外，地图上没有位置标记，只在列表里'}</small>
  ${g.url ? `<a href="${esc(g.url)}" target="_blank" rel="noopener">${esc(g.url)}</a>
  <div class="act"><button type="button" class="b2 cp" data-i="${i}">复制楼盘网址</button><button type="button" class="b1 op" data-i="${i}">打开</button></div>` : ''}
  <details${g.url ? '' : ' open'}><summary>每一套的网址（${g.links.length}）</summary><ol>${g.links.map((l) => `<li>${l.kind === 'rent' ? '出租' : '出售'} ${money(l.price)}${l.beds ? ' · ' + esc(l.beds) + ' 房' : ''} · <a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.url.replace('https://', ''))}</a></li>`).join('')}</ol></details></div>`).join('')
      + (x.skipped.length ? `<p class="msg err">找不到地图位置、没有收录的楼盘：${x.skipped.map(esc).join('、')}</p>` : '')
      + (x.missing ? `<p class="msg err">有 ${x.missing} 套价格不明，网站没有显示</p>` : '');
    out.querySelectorAll('.cp').forEach((b) => copyBtn(b, x.condos[b.dataset.i].url));
    out.querySelectorAll('.op').forEach((b) => { b.onclick = () => window.open(x.condos[b.dataset.i].url + '?dev=1', '_blank', 'noopener'); });
  }

  go.onclick = async () => {
    const text = ta.value.trim();
    if (!text) { say('请先贴上链接', true); ta.focus(); return; }
    go.disabled = true; out.innerHTML = '';
    try {
      say(''); progStart();
      const r = await fetch('/api/explore/admin/add', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: text }) });
      if (r.status === 401) { progEnd(false); return signedOut(); }
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || '收录失败');
      const x = await poll(d.job);
      progEnd(true);
      if (x.mode === 'many') { showMany(x); ta.value = ''; return; }
      say(x.added ? '收录好了，已经显示在网站上' : '这套之前已经收录过，网址如下');
      out.innerHTML = `<div class="res"><div>${esc(x.project)} · ${x.kind === 'rent' ? '出租' : '出售'} · RM ${Number(x.price).toLocaleString('en')} · ${esc(AREA[x.area] || x.area)}</div>
  <small>${x.photos} 张照片${x.pin ? '' : ' · 在区域外，地图上没有位置标记，只在列表里'}</small>
  <a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.url)}</a>
  <div class="act"><button type="button" class="b2 cp">复制网址</button><button type="button" class="b1 op">打开</button></div></div>`;
      q('.cp').onclick = async (e) => {
        try { await navigator.clipboard.writeText(x.url); e.target.textContent = '已复制'; } catch (err) { e.target.textContent = '复制不了，请长按网址'; }
      };
      q('.op').onclick = () => window.open(x.url + '?dev=1', '_blank', 'noopener');
      ta.value = '';
    } catch (e) {
      progEnd(false); say(e.message || '收录失败', true);
    } finally {
      go.disabled = false;
    }
  };
})();
