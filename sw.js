// My News service worker: keeps the app working offline, serves downloaded pictures,
// refreshes Guardian topics in the background when Android allows, and shows notifications.
const CACHE = 'mynews-v22';
const IMG_CACHE = 'mynews-img';
const SHELL = ['./', 'index.html', 'manifest.json', 'icon-192.png', 'icon-512.png'];
// Firefox's Reader View code, used to pull article text out of web pages: kept locally once downloaded
const READER = 'https://cdn.jsdelivr.net/npm/@mozilla/readability@0.5.0/Readability.js';

// {cache: 'reload'} makes sure a new version stores fresh files, not old ones from the browser's cache
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))
  .then(() => c.add(new Request(READER, { mode: 'cors' })).catch(() => {})))); self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE && k !== IMG_CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Pictures saved by "Download for offline" are served from storage
  if (req.destination === 'image' && url.origin !== location.origin) {
    e.respondWith(caches.open(IMG_CACHE).then(c => c.match(req.url)).then(r => r || fetch(req)));
    return;
  }
  if (req.url === READER) { e.respondWith(caches.open(CACHE).then(c => c.match(READER).then(r => r || fetch(req).then(n => { if (n.ok) c.put(READER, n.clone()); return n; })))); return; }
  if (url.origin !== location.origin) return;            // never touch API calls
  // App files: open instantly from the saved copy, and fetch any update in the background
  // (a weak connection can no longer keep the app on a blank screen)
  e.respondWith(caches.open(CACHE).then(async c => {
    const saved = (await c.match(req, { ignoreSearch: true })) || (req.mode === 'navigate' ? (await c.match('index.html')) || (await c.match('./')) : null);
    const fresh = fetch(req).then(r => { if (r.ok) c.put(req, r.clone()); return r; }).catch(() => null);
    if (saved) { e.waitUntil(fresh); return saved; }
    return (await fresh) || new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } });
  }));
});

// ---------- Small IndexedDB helper (same store the app uses) ----------
function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('mynews', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function kvGet(k) { const d = await db(); return new Promise((res, rej) => { const q = d.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); }
async function kvSet(k, v) { const d = await db(); return new Promise((res, rej) => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = res; t.onerror = () => rej(t.error); }); }

// ---------- Background refresh of Guardian topics ----------
const strip = h => String(h || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
function guardianImage(x) {
  const els = (x.elements || []).filter(e => e.type === 'image' && (e.assets || []).length);
  const el0 = els.find(e => e.relation === 'main') || els.find(e => e.relation === 'thumbnail') || els[0];
  if (el0) {
    const w = a => +((a.typeData && a.typeData.width) || 0);
    const assets = el0.assets.filter(a => a.file && !(a.typeData && a.typeData.isMaster));
    const good = assets.filter(a => w(a) && w(a) <= 1000).sort((a, b) => w(b) - w(a))[0] || assets.sort((a, b) => w(a) - w(b))[0];
    if (good) return good.file;
  }
  const f = x.fields || {};
  if (f.thumbnail) return f.thumbnail;
  const m = f.main && /<img[^>]+src="([^"]+)"/i.exec(f.main); return m ? m[1].replace(/&amp;/g, '&') : '';
}
async function backgroundRefresh() {
  const cfg = await kvGet('config');
  if (!cfg || !cfg.topics || !cfg.topics.length) return;
  const today = new Date().toLocaleDateString('en-CA');
  const cutoff = Date.now() - (cfg.keepDays || 3) * 86400000;
  let calls = 0;
  for (const t of cfg.topics.slice(0, 12)) {
    const cached = await kvGet(t.ck); const old = cached ? cached.items : [];
    if (cached && Date.now() - cached.at < 30 * 60 * 1000) continue;
    const p = new URLSearchParams({ 'api-key': cfg.key || 'test', 'page-size': 50, 'order-by': 'newest', 'type': 'article',
      'show-fields': 'headline,trailText,byline,body,wordcount,thumbnail,main', 'show-elements': 'image' });
    if (t.type === 'section') p.set('section', t.id); else if (t.type === 'tag') p.set('tag', t.id); else p.set('q', t.q);
    if (old.length) p.set('from-date', old[0].date.slice(0, 10));
    let r; try { calls++; r = await fetch('https://content.guardianapis.com/search?' + p); } catch { break; }
    if (!r.ok) break;
    const res = (await r.json()).response.results || [];
    const fresh = res.map(x => ({
      id: x.id, date: x.webPublicationDate, section: x.sectionName, headline: (x.fields && x.fields.headline) || x.webTitle,
      trail: strip(x.fields && x.fields.trailText), byline: (x.fields && x.fields.byline) || '', words: (x.fields && +x.fields.wordcount) || 0,
      body: (x.fields && x.fields.body) || '', thumb: guardianImage(x), lang: 'en'
    })).filter(a => a.body);
    const byId = new Map(); [...fresh, ...old].forEach(a => { if (!byId.has(a.id)) byId.set(a.id, a); });
    const merged = [...byId.values()].sort((a, b) => b.date.localeCompare(a.date)).filter(a => Date.parse(a.date) >= cutoff).slice(0, 300);
    await kvSet(t.ck, { at: Date.now(), items: merged });
  }
  const sc = (await kvGet('swcalls')) || { day: today, n: 0 };
  await kvSet('swcalls', { day: today, n: (sc.day === today ? sc.n : 0) + calls });
  await kvSet('bglast', new Date().toISOString());
}
self.addEventListener('periodicsync', e => { if (e.tag === 'news-refresh') e.waitUntil(backgroundRefresh().catch(() => {})); });

// ---------- Notifications ----------
self.addEventListener('push', e => {
  let list = [];
  try { const d = e.data ? e.data.json() : null; list = d ? (Array.isArray(d) ? d : [d]) : []; } catch {}
  if (!list.length) list = [{ title: 'My News', body: 'New stories are waiting for you', tag: 'generic' }];
  e.waitUntil(Promise.all(list.slice(0, 4).map(n => self.registration.showNotification(n.title || 'My News', {
    body: n.body || '', tag: n.tag || n.id || undefined, icon: 'icon-192.png', badge: 'icon-192.png', data: n
  }))));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const item = (e.notification.data || {}).item || null;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    for (const c of cs) { if ('focus' in c) { if (item) c.postMessage({ open: item }); return c.focus(); } }
    return self.clients.openWindow('./' + (item ? '#open=' + encodeURIComponent(JSON.stringify(item)) : ''));
  }));
});
