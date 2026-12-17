/* Service worker básico — cachea el cascarón de la app para abrir sin conexión.
   Los datos reales vivirán en Supabase; nunca se cachean respuestas de la API. */
const CACHE = "polancocapital-v3";
const ASSETS = ["./", "index.html", "styles.css", "app.js", "config.js", "manifest.json", "icon.png", "logo.png"];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(ASSETS)));
  self.skipWaiting();
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
  );
  self.clients.claim();
});

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  event.respondWith(
    caches.match(event.request).then(cached =>
      cached || fetch(event.request).then(response => {
        const copy = response.clone();
        caches.open(CACHE).then(cache => cache.put(event.request, copy));
        return response;
      }).catch(() => caches.match("index.html"))
    )
  );
});
