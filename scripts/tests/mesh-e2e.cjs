// OST Mesh end-to-end check. Feed/profile calls are mocked; chat uses the real hub with throwaway identities.
// PW=<path to playwright> SITE=http://127.0.0.1:8789/ OUT=<screenshot dir> node scripts/tests/mesh-e2e.cjs
const { chromium } = require(process.env.PW || 'playwright');
const SITE = process.env.SITE || 'http://127.0.0.1:8789/', OUT = process.env.OUT || '.';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let fails = 0; const R = (n, ok, d) => { if (!ok) fails++; console.log((ok ? 'PASS ' : 'FAIL ') + n + (ok ? '' : ' ' + JSON.stringify(d))); };
const A1 = 'ost-mesh:aaaa-bbbb-cccc-0001', A2 = 'ost-mesh:aaaa-bbbb-cccc-0002';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const authors = { [A1]: { addr: A1, name: 'Sample Ana', emoji: '🦊' }, [A2]: { addr: A2, name: '<img src=x onerror=window.__xss=1>', emoji: '🐸' } };
const now = Date.now();
const posts = Array.from({ length: 14 }, (_, i) => ({ id: 'p' + String(i).padStart(20, '0'), author: i % 2 ? A2 : A1, ts: now - i * 36e5, text: i === 1 ? '<script>window.__xss=1</script><b>bold</b> sample text' : 'Sample post ' + i + ' with a little text to wrap over a couple of lines on phones.', media: [], likes: i, dislikes: 0, comments: i, tips: i ? {} : { OST: 5 }, my: '' }));
const BANDS = { d1440: [1440, 900], d1100: [1100, 800], d1024: [1024, 768], p390: [390, 844], p320: [320, 640] };
async function open(b, band, mock) {
  const [width, height] = BANDS[band], phone = band[0] === 'p';
  const ctx = await b.newContext({ viewport: { width, height }, isMobile: phone, hasTouch: phone, serviceWorkers: 'block', deviceScaleFactor: 1 });
  await ctx.addInitScript(() => { localStorage.setItem('ost_prefs', JSON.stringify({ lang: 'en', currency: 'USD', welcomeVersion: 'currency-picker-v2' })); localStorage.setItem('ost.welcome.version', 'currency-picker-v2'); });
  const p = await ctx.newPage(); p.errs = []; p.band = band; p.phone = phone; p.on('pageerror', e => p.errs.push(String(e).slice(0, 200)));
  if (mock) await p.route(/\/mesh\/v1\/social\//, (r) => {
    const u = new URL(r.request().url()), j = (o) => r.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }, body: JSON.stringify(Object.assign({ ok: true, authors }, o)) });
    if (r.request().method() === 'OPTIONS') return j({});
    if (/\/media\//.test(u.pathname)) return r.fulfill({ status: 200, contentType: 'image/png', body: PNG });
    if (/feed$/.test(u.pathname)) return j({ posts });
    if (/post$/.test(u.pathname)) return j({ posts: [posts.find(x => x.id === u.searchParams.get('id')) || posts[0]] });
    if (/comments$/.test(u.pathname)) return j({ comments: [{ id: 'c1', author: A2, text: 'Sample reply', ts: now }] });
    if (/stories$/.test(u.pathname)) return j({ groups: [{ author: A1, profile: authors[A1], items: [{ id: 's1', ts: now, text: 'Sample story', media: { id: 'm1', mime: 'image/png' } }] }] });
    if (/user$/.test(u.pathname)) return j({ user: authors[u.searchParams.get('addr')] || { addr: u.searchParams.get('addr') }, posts: posts.slice(0, 3), followers: 2, following: 1 });
    return j({ items: [], people: [authors[A1]], users: [], follows: [] });
  });
  for (let t = 0; ; t++) { await p.goto(SITE, { waitUntil: 'domcontentloaded', timeout: 90000 }); if (await p.waitForFunction(() => window.OST_MESH_APP && window.OST_SOCIAL && OST_MESH_APP.state().address, null, { timeout: 45000 }).then(() => 1, () => 0)) break; if (t > 2) throw new Error('app never booted'); }
  return p;
}
const view = (p) => p.evaluate(() => ({ open: OST_MESH_APP.core.isOpen(), view: OST_MESH_APP.state().view }));
// Overflow, text contrast is left to design review; this catches clipped layouts and small targets.
const layout = (p) => p.evaluate((phone) => {
  const root = document.getElementById('ostMeshApp'), W = innerWidth, bad = [], small = [];
  for (const el of root.querySelectorAll('button,a[href],input,textarea,[role=button]')) {
    const r = el.getBoundingClientRect(); if (!r.width || !r.height || getComputedStyle(el).visibility === 'hidden') continue;
    let clip = false; for (let a = el.parentElement; a && a !== root; a = a.parentElement) if (/auto|scroll|hidden/.test(getComputedStyle(a).overflowX)) { clip = true; break; }
    if (!clip && (r.right > W + 1 || r.left < -1)) bad.push((el.dataset.act || el.className || el.tagName) + '@' + Math.round(r.left) + '-' + Math.round(r.right));
    if (phone && !el.closest('.osl-text') && (r.height < 43 || r.width < 43) && el.tagName !== 'A') small.push((el.dataset.act || el.className || el.tagName) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
  }
  for (const av of root.querySelectorAll('.omx-av > .omx-i')) { const o = av.parentElement.getBoundingClientRect(), i = av.getBoundingClientRect(); if (o.width && (i.bottom > o.bottom + 1 || i.right > o.right + 1)) bad.push('avatar icon outside its circle'); }
  return { page: document.documentElement.scrollWidth > W + 1, bad: bad.slice(0, 5), small: [...new Set(small)].slice(0, 8) };
}, p.phone);
(async () => {
  const b = await chromium.launch();
  for (const band of Object.keys(BANDS)) {
    const p = await open(b, band, true);
    try {
      await p.evaluate(() => OST_SOCIAL.open());
      await p.waitForFunction(() => document.querySelectorAll('#oslPosts .osl-post').length > 5, null, { timeout: 25000 }); await sleep(900);
      await p.screenshot({ path: `${OUT}/${band}-feed.png` });
      let l = await layout(p); R(band + ' feed layout', !l.page && !l.bad.length && !l.small.length, l);
      R(band + ' hostile names and posts stay text', !(await p.evaluate(() => window.__xss)), 'xss ran');
      const op = p.locator('#oslPosts [data-act="sx-open"]').first(); await op.evaluate(e => e.click()); await sleep(700);
      R(band + ' post opens', (await view(p)).view === 'post', await view(p)); await p.screenshot({ path: `${OUT}/${band}-post.png` });
      await p.goBack(); await sleep(700); let v = await view(p); R(band + ' Back: post -> feed', v.open && v.view === 'feed', v);
      await p.evaluate(() => { const e = document.querySelector('[data-act="sx-story"]'); if (e) e.click(); }); await sleep(900);
      const st = await p.evaluate(() => !!document.querySelector('#oslStory.on'));
      if (st) { await p.screenshot({ path: `${OUT}/${band}-story.png` }); await p.keyboard.press('Escape'); await sleep(500); v = await view(p); R(band + ' Escape closes only the story', v.open && !(await p.evaluate(() => !!document.querySelector('#oslStory.on'))), v); } else R(band + ' story opens', band === 'd1024' || band === 'd1100', 'no story control');
      await p.evaluate(() => OST_SOCIAL.compose()); await sleep(900); await p.screenshot({ path: `${OUT}/${band}-compose.png` });
      l = await layout(p); R(band + ' composer layout', !l.page && !l.bad.length, l); await p.keyboard.press('Escape'); await sleep(500); v = await view(p); R(band + ' Escape leaves composer, app stays', v.open && v.view === 'feed', v);
      for (const t of ['chats', 'add', 'me', 'settings']) { await p.evaluate((t) => OST_MESH_APP.open(t), t); await sleep(700); await p.screenshot({ path: `${OUT}/${band}-${t}.png` }); l = await layout(p); R(`${band} ${t} layout`, !l.page && !l.bad.length && !l.small.length, l); }
      await p.evaluate(() => OST_MESH_APP.close()); await sleep(600);
      R(band + ' close releases the page', await p.evaluate(() => !OST_MESH_APP.core.isOpen() && getComputedStyle(document.documentElement).overflowY !== 'hidden'), 'locked');
      R(band + ' no page errors', !p.errs.length, p.errs);
    } catch (e) { R(band + ' run', false, String(e).slice(0, 300)); }
    await p.context().close();
  }
  const a = await open(b, 'd1440', true), c = await open(b, 'p390', true);
  try {
    const addr = async (p) => p.evaluate(() => OST_MESH_APP.state().address), aa = await addr(a), ca = await addr(c);
    for (const [p, n] of [[a, 'zz-test desk'], [c, 'zz-test phone']]) { await p.waitForFunction(() => OST_MESH_APP.state().announced, null, { timeout: 30000 }).catch(() => {}); const e = await p.evaluate((n) => OST_MESH_APP.core.saveProfile({ name: n }).then(() => '', (e) => String(e)), n); R('live: name saved (' + p.band + ')', !e, e); await sleep(1200); }
    await a.evaluate((x) => OST_MESH_APP.core.addPerson({ addr: x }), ca); await sleep(2500);
    await c.evaluate((x) => OST_MESH_APP.core.addPerson({ addr: x }), aa); await sleep(2500);
    R('live: both sides are friends', await a.evaluate((x) => OST_MESH_APP.core.contact(x).state, ca) === 'friend' && await c.evaluate((x) => OST_MESH_APP.core.contact(x).state, aa) === 'friend', 'not friends');
    await a.evaluate((x) => OST_MESH_APP.openChat(x), ca); await c.evaluate(() => OST_MESH_APP.close()); await sleep(900);
    const say = async (p, t) => { await p.fill('#omxText', t); await p.evaluate(() => document.getElementById('omxSend').click()); };
    await say(a, 'hello <b>there</b>\nline two'); 
    await c.waitForFunction(() => OST_MESH_APP.unread() > 0, null, { timeout: 20000 }).then(() => R('live: message reaches the closed phone app as unread', true), () => R('live: message reaches the closed phone app as unread', false, 'no unread'));
    R('live: unread count in the tab title', /^\(\d+\)/.test(await c.title()), await c.title());
    await c.evaluate((x) => OST_MESH_APP.openChat(x), aa);
    R('live: text arrives literally', await c.waitForFunction(() => document.querySelector('#omxMsgs') && document.querySelector('#omxMsgs').innerText.includes('hello <b>there</b>'), null, { timeout: 15000 }).then(() => true, () => false), await c.evaluate(() => (document.querySelector('#omxMsgs') || {}).innerText));
    await say(c, 'reply from phone 👍'); 
    R('live: reply arrives', await a.waitForFunction(() => document.querySelector('#omxMsgs').innerText.includes('reply from phone'), null, { timeout: 20000 }).then(() => true, () => false), 'no reply');
    await c.context().setOffline(true); await say(c, 'sent while offline'); await sleep(1500); await c.context().setOffline(false);
    R('live: offline message is resent', await a.waitForFunction(() => document.querySelector('#omxMsgs').innerText.includes('sent while offline'), null, { timeout: 60000 }).then(() => true, () => false), 'not resent');
    await a.screenshot({ path: `${OUT}/live-desk-chat.png` }); await c.screenshot({ path: `${OUT}/live-phone-chat.png` });
    let l = await layout(c); R('live: phone thread layout', !l.page && !l.bad.length && !l.small.length, l);
    await c.goBack(); await sleep(600); let v = await view(c); R('live: phone Back goes chat -> list', v.open && v.view === 'chats', v);
    R('live: no page errors', !a.errs.length && !c.errs.length, [a.errs, c.errs]);
  } catch (e) { R('live run', false, String(e).slice(0, 300)); }
  await b.close(); console.log(fails ? fails + ' FAILED' : 'ALL PASS'); process.exit(fails ? 1 : 0);
})();
