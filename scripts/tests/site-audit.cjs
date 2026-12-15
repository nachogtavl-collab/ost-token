// Visits every section on desktop and phone and reports what a visitor would find broken.
// PW=<playwright> SITE=http://127.0.0.1:8787/ OUT=<dir> node scripts/tests/site-audit.cjs [desktop|phone]
const { chromium } = require(process.env.PW || 'playwright');
const SITE = process.env.SITE || 'http://127.0.0.1:8787/', OUT = process.env.OUT || '.';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
(async () => {
  const b = await chromium.launch();
  for (const dev of process.argv[2] ? [process.argv[2]] : ['desktop', 'phone']) {
    const phone = dev === 'phone';
    const ctx = await b.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' });
    await ctx.addInitScript(() => { localStorage.setItem('ost_prefs', JSON.stringify({ lang: 'en', currency: 'USD', welcomeVersion: 'currency-picker-v2' })); localStorage.setItem('ost.welcome.version', 'currency-picker-v2'); });
    const p = await ctx.newPage(), bad = new Map(), errs = new Map(), hits = new Map(); let at = 'load';
    const add = (m, k) => m.set(k, (m.get(k) || new Set()).add(at));
    const short = (u) => u.replace(/api-key=[^&]+/, 'api-key=*').replace(/([?&][^=]+=)[^&]{30,}/g, '$1…').slice(0, 130);
    p.on('pageerror', e => add(errs, 'pageerror: ' + String(e).slice(0, 180)));
    p.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) add(errs, 'console: ' + m.text().slice(0, 180)); });
    p.on('response', r => { const k = new URL(r.url()).host; hits.set(k, (hits.get(k) || 0) + 1); if (r.status() >= 400) add(bad, r.status() + ' ' + short(r.url())); });
    p.on('requestfailed', r => { const t = r.failure() && r.failure().errorText; if (!/ABORTED/.test(t)) add(bad, t + ' ' + short(r.url())); });
    await p.goto(SITE, { waitUntil: 'load', timeout: 90000 }); await sleep(6000);
    const ids = await p.evaluate(() => [...document.querySelectorAll('main section[id], body > section[id], section[id]')].filter(s => !s.parentElement.closest('section[id]')).map(s => s.id));
    console.log('\n=== ' + dev + ' sections: ' + ids.join(' '));
    for (const id of ids) {
      at = id; await p.evaluate((i) => { location.hash = '#' + i; if (window.OST_COMPARTMENTS) OST_COMPARTMENTS.activate(i, true); }, id).catch(() => {}); await sleep(2600);
      await p.evaluate(async () => { for (let y = 0; y < Math.min(document.documentElement.scrollHeight, 9000); y += 700) { scrollTo(0, y); await new Promise(r => setTimeout(r, 90)); } scrollTo(0, 0); }); await sleep(500);
      const r = await p.evaluate((id) => {
        const s = document.getElementById(id), W = innerWidth, o = []; if (!s) return { gone: 1 };
        const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1 && getComputedStyle(e).visibility !== 'hidden'; };
        for (const e of s.querySelectorAll('button,a,input,h1,h2,h3,p,img,table,canvas,div')) { if (!vis(e)) continue; const r = e.getBoundingClientRect(); if (r.right > W + 2 && r.left < W) { let c = false; for (let a = e.parentElement; a && a !== document.body; a = a.parentElement) if (/auto|scroll|hidden|clip/.test(getComputedStyle(a).overflowX)) { c = true; break; } if (!c) o.push((e.id ? '#' + e.id : e.tagName + '.' + String(e.className).split(' ')[0]) + ' +' + Math.round(r.right - W)); } }
        const img = [...s.querySelectorAll('img')].filter(i => vis(i) && i.complete && !i.naturalWidth).map(i => i.src.slice(0, 100));
        const t = s.innerText || '';
        return { h: Math.round(s.getBoundingClientRect().height), text: t.trim().length, page: document.documentElement.scrollWidth - W, over: o.slice(0, 4), img: img.slice(0, 5), junk: (t.match(/\b(undefined|NaN|\[object Object\]|Infinity|null)\b/g) || []).slice(0, 4), wait: (t.match(/[^\n]*(Loading|Connecting|Fetching|Waiting)[^\n]{0,40}/gi) || []).slice(0, 4), past: [...new Set(t.match(/[^\n]{0,30}\b(by|until|ends|launch(es|ing)?|coming|Q[1-4])\b[^\n]{0,10}20(25|26)\b/gi) || [])].slice(0, 4), dead: [...s.querySelectorAll('a[href="#"],a:not([href])')].filter(vis).map(a => a.textContent.trim().slice(0, 30)).slice(0, 6) };
      }, id).catch(e => ({ err: String(e).slice(0, 100) }));
      const flags = Object.entries(r).filter(([k, v]) => k === 'page' ? v > 2 : k === 'h' ? v < 60 : k === 'text' ? v < 20 : Array.isArray(v) ? v.length : v);
      console.log(id.padEnd(16), r.h + 'px', flags.length ? JSON.stringify(Object.fromEntries(flags)) : 'ok');
      await p.screenshot({ path: `${OUT}/${dev}-${id}.png` }).catch(() => {});
    }
    console.log('-- failed requests'); for (const [k, v] of bad) console.log(k, '[' + [...v].slice(0, 4) + ']');
    console.log('-- errors'); for (const [k, v] of errs) console.log(k, '[' + [...v].slice(0, 4) + ']');
    console.log('-- hosts', [...hits].sort((a, b) => b[1] - a[1]).slice(0, 10).map(x => x.join(':')).join(' ')); await ctx.close();
  }
  await b.close();
})();
