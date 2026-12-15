// Presses every visible button in each section and lists the ones where nothing happens:
// no DOM change, no request, no notice, no navigation, no focus change.
// PW=<playwright> SITE=http://127.0.0.1:8787/ node scripts/tests/dead-buttons.cjs [desktop|phone] [section ...]
const { chromium } = require(process.env.PW || 'playwright');
const SITE = process.env.SITE || 'http://127.0.0.1:8787/';
const dev = /^(desktop|phone)$/.test(process.argv[2] || '') ? process.argv[2] : 'desktop';
const only = process.argv.slice(/^(desktop|phone)$/.test(process.argv[2] || '') ? 3 : 2);
(async () => {
  const b = await chromium.launch(); const phone = dev === 'phone';
  const ctx = await b.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' });
  await ctx.addInitScript(() => {
    localStorage.setItem('ost_prefs', JSON.stringify({ lang: 'en', currency: 'USD', welcomeVersion: 'currency-picker-v2' })); localStorage.setItem('ost.welcome.version', 'currency-picker-v2');
    window.open = () => { window.__acted = (window.__acted || 0) + 1; return null; };
  });
  const p = await ctx.newPage(); let net = 0; const errs = new Set();
  p.on('request', () => net++); p.on('pageerror', e => errs.add(String(e).slice(0, 160))); p.on('dialog', d => d.dismiss().catch(() => {}));
  ctx.on('page', (np) => { if (np !== p) np.close().catch(() => {}); });
  const load = async (id) => { await p.goto(SITE + '#' + id, { waitUntil: 'load', timeout: 90000 }); await p.waitForTimeout(4500); await p.evaluate((i) => { location.hash = '#' + i; }, id); await p.waitForTimeout(1500); };
  await load('home');
  const ids = only.length ? only : await p.evaluate(() => [...document.querySelectorAll('section[id]')].filter(s => !s.parentElement.closest('section[id]') && s.offsetHeight > 60).map(s => s.id));
  let total = 0, dead = 0;
  for (const id of ids) {
    await load(id);
    const n = await p.evaluate((id) => { const s = document.getElementById(id); let i = 0; for (const e of s.querySelectorAll('button, [role=button], a[href^="#"], a:not([href]), [data-act], [onclick]')) { const r = e.getBoundingClientRect(); if (r.width > 4 && r.height > 4 && !e.disabled && getComputedStyle(e).visibility !== 'hidden' && !e.closest('[hidden]')) e.setAttribute('data-dbt', String(i++)); } return i; }, id);
    const deadHere = [];
    for (let i = 0; i < Math.min(n, 140); i++) {
      const before = net;
      const r = await p.evaluate(async (i) => {
        const e = document.querySelector('[data-dbt="' + i + '"]'); if (!e || !e.isConnected) return { skip: 'gone' };
        const rect = e.getBoundingClientRect(); if (!rect.width) return { skip: 'hidden' };
        e.scrollIntoView({ block: 'center' }); await new Promise(r => setTimeout(r, 60));
        const label = (e.getAttribute('aria-label') || e.textContent || e.title || e.id || e.className || '').trim().replace(/\s+/g, ' ').slice(0, 46);
        let changed = 0; const mo = new MutationObserver((l) => { changed += l.length; }); mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
        const st = { hash: location.hash, y: scrollY, focus: document.activeElement, acted: window.__acted || 0 };
        const rr = e.getBoundingClientRect(), top = document.elementFromPoint(rr.left + rr.width / 2, rr.top + rr.height / 2);
        const covered = top && !(e.contains(top) || top.contains(e)) ? (top.id || String(top.className).split(' ')[0] || top.tagName) : '';
        try { e.click(); } catch (_) {}
        await new Promise(r => setTimeout(r, 420)); mo.disconnect();
        const did = changed > 0 || location.hash !== st.hash || Math.abs(scrollY - st.y) > 4 || (document.activeElement !== st.focus && document.activeElement !== e) || (window.__acted || 0) !== st.acted;
        return { label, did, covered, tag: e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (e.className && typeof e.className === 'string' ? '.' + e.className.split(' ')[0] : '') };
      }, i).catch(() => ({ skip: 'nav' }));
      if (r.skip) { if (r.skip === 'nav') await load(id); continue; }
      total++;
      if (!r.did && net === before) { dead++; deadHere.push(r.label + ' <' + r.tag + '>' + (r.covered ? ' [covered by ' + r.covered + ']' : '')); }
      await p.keyboard.press('Escape').catch(() => {});
      await p.evaluate(() => { try { window.OST_NUKE_OVERLAYS && 0; document.querySelectorAll('.modal.active,.open[role=dialog]').forEach(m => m.classList.remove('active', 'open')); if (window.OST_MESH_APP && OST_MESH_APP.core && OST_MESH_APP.core.isOpen()) OST_MESH_APP.close(); } catch (_) {} });
    }
    console.log(id.padEnd(15), (n + ' controls').padEnd(14), deadHere.length ? 'DEAD ' + deadHere.length + ':\n    ' + deadHere.join('\n    ') : 'all respond');
  }
  console.log('\n' + dev + ': ' + total + ' pressed, ' + dead + ' did nothing; page errors: ' + JSON.stringify([...errs]));
  await b.close();
})();
