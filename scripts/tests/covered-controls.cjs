// Lists buttons and links that another element sits on top of, so a tap never reaches them.
// PW=<playwright> SITE=http://127.0.0.1:8787/ node scripts/tests/covered-controls.cjs
const { chromium } = require(process.env.PW || 'playwright');
const SITE = process.env.SITE || 'http://127.0.0.1:8787/';
(async () => {
  const b = await chromium.launch(); let bad = 0;
  for (const dev of ['desktop', 'phone']) {
    const phone = dev === 'phone';
    const ctx = await b.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' });
    await ctx.addInitScript(() => { localStorage.setItem('ost_prefs', JSON.stringify({ lang: 'en', currency: 'USD', welcomeVersion: 'currency-picker-v2' })); localStorage.setItem('ost.welcome.version', 'currency-picker-v2'); });
    const p = await ctx.newPage();
    await p.goto(SITE, { waitUntil: 'load', timeout: 90000 }); await p.waitForTimeout(5000);
    const ids = await p.evaluate(() => [...document.querySelectorAll('section[id]')].filter(s => !s.parentElement.closest('section[id]')).map(s => s.id));
    for (const id of ids) {
      await p.evaluate((i) => { location.hash = '#' + i; }, id); await p.waitForTimeout(2200);
      const found = await p.evaluate(async (id) => {
        const s = document.getElementById(id), out = [], vh = innerHeight; if (!s || s.offsetHeight < 60) return out;
        for (const e of s.querySelectorAll('button, [role=button], a[href], input, select, textarea')) {
          let r = e.getBoundingClientRect();
          if (r.width < 6 || r.height < 6 || e.disabled || getComputedStyle(e).visibility === 'hidden' || getComputedStyle(e).pointerEvents === 'none') continue;
          // Put it mid-screen, clear of the fixed header, dock and tab bar.
          scrollBy({ top: r.top + r.height / 2 - vh * 0.45, behavior: 'instant' }); await new Promise(q => setTimeout(q, 40)); r = e.getBoundingClientRect();
          const x = Math.min(innerWidth - 2, Math.max(2, r.left + r.width / 2)), y = r.top + r.height / 2;
          if (y < 0 || y > vh || r.left > innerWidth || r.right < 0) continue;   // inside a scroller, off screen
          const top = document.elementFromPoint(x, y);
          if (!top || e.contains(top) || top.contains(e) || (top.closest('label') && top.closest('label').contains(e))) continue;
          const name = (e.getAttribute('aria-label') || e.textContent || e.placeholder || e.id || '').trim().replace(/\s+/g, ' ').slice(0, 40);
          const by = top.id ? '#' + top.id : top.tagName.toLowerCase() + '.' + String(top.className).split(' ')[0];
          const fixed = (() => { for (let a = top; a; a = a.parentElement) if (/fixed|sticky/.test(getComputedStyle(a).position)) return true; return false; })();
          out.push(name + '  <' + e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + '>  covered by ' + by + (fixed ? ' (floating)' : ''));
        }
        return [...new Set(out)];
      }, id);
      if (found.length) { bad += found.length; console.log(dev + ' ' + id + ':\n    ' + found.slice(0, 14).join('\n    ') + (found.length > 14 ? '\n    … ' + (found.length - 14) + ' more' : '')); }
    }
    await ctx.close();
  }
  await b.close(); console.log(bad ? bad + ' covered controls' : 'no covered controls');
})();
