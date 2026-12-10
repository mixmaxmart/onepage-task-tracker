// Оболочка приложения открывается сразу из кэша (не ждём сеть), а свежая версия качается в фоне.
// Если на сервере вышла новая версия, страница получает сообщение и тихо перезагружается (см. index.html).
// Данные всегда идут из Supabase мимо этого кэша.
const CACHE = "radar-v121";
const SHELL = ["/", "/config.js", "/db.js", "/vendor/supabase-2.118.0.js", "/manifest.webmanifest", "/icon-180.png", "/icon-192.png", "/icon-512.png", "/icons/granola.png", "/icons/onepage.png"];
self.addEventListener("install", (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});

const keyOf = (req) => (req.mode === "navigate" ? "/" : req);
async function same(a, b) {
  if (!a || !b) return false;
  const ea = a.headers.get("etag"), eb = b.headers.get("etag");
  if (ea && eb) return ea === eb;
  return (await a.clone().text()) === (await b.clone().text());
}
async function refresh(req, cached) {
  // Запрос навигации нельзя передать в fetch с опциями, поэтому для него новый запрос по тому же адресу.
  const r = await fetch(req.mode === "navigate" ? new Request(req.url, { cache: "no-cache", credentials: "same-origin" }) : new Request(req, { cache: "no-cache" }));
  if (!r.ok || r.type !== "basic") return r;
  const c = await caches.open(CACHE);
  const changed = cached && !(await same(cached, r));
  await c.put(keyOf(req), r.clone());
  if (changed) {
    const path = new URL(req.url).pathname;
    for (const cl of await self.clients.matchAll({ type: "window" })) cl.postMessage({ type: "radar-updated", path });
  }
  return r;
}
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin || u.pathname.startsWith("/api/") || u.pathname.startsWith("/mcp")) return;
  e.respondWith((async () => {
    const cached = await caches.match(keyOf(e.request), { ignoreSearch: e.request.mode === "navigate" });
    const net = refresh(e.request, cached && cached.clone()); // копия: тело оригинала уйдёт странице
    if (cached) { e.waitUntil(net.catch(() => {})); return cached; }
    try { return await net; } catch { return (await caches.match("/")) || Response.error(); }
  })());
});
