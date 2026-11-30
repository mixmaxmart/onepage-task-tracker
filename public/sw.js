// Оболочка приложения работает офлайн; данные всегда идут из сети (Supabase).
const CACHE = "radar-v116";
const SHELL = ["/", "/config.js", "/db.js", "/vendor/supabase-2.118.0.js", "/manifest.webmanifest", "/icon-180.png", "/icon-192.png", "/icon-512.png", "/icons/granola.png", "/icons/onepage.png"];
self.addEventListener("install", (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin || u.pathname.startsWith("/api/") || u.pathname.startsWith("/mcp")) return;
  // Сначала сеть, при офлайне кэш.
  e.respondWith(
    fetch(e.request)
      .then((r) => { if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); } return r; })
      .catch(() => caches.match(e.request).then((r) => r || caches.match("/")))
  );
});
