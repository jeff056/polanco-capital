/* Service worker — Polanco Capital.
   Estrategia anti-caché-vieja:
   - HTML/CSS/JS/config/manifest: network-first (siempre lo último publicado;
     la caché solo entra si no hay conexión).
   - Iconos/imágenes: cache-first (no cambian entre versiones).
   - API de Supabase (otro origen): nunca se intercepta ni se cachea.
   - skipWaiting + clients.claim: la versión nueva toma control de inmediato,
     sin esperar a que se cierren todas las pestañas. */
const CACHE = "polancocapital-v11";
const ASSETS = ["./", "index.html", "styles.css", "app.js", "config.js", "manifest.json", "icon.png"];

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // cache:"reload" salta la caché HTTP del navegador: precachea lo recién publicado.
    await Promise.all(ASSETS.map(asset =>
      cache.add(new Request(asset, { cache: "reload" })).catch(() => {})
    ));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

function isImage(url, request) {
  return request.destination === "image" || /\.(png|jpe?g|svg|ico|webp)$/i.test(url.pathname);
}

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;

  if (isImage(url, event.request)) {
    // Cache-first solo para iconos/imágenes.
    event.respondWith(
      caches.match(event.request).then(cached => cached || fetch(event.request).then(response => {
        const copy = response.clone();
        caches.open(CACHE).then(cache => cache.put(event.request, copy));
        return response;
      }))
    );
    return;
  }

  // Network-first para navegación y código: diseño nuevo al instante,
  // caché como respaldo sin conexión.
  event.respondWith((async () => {
    try {
      const response = await fetch(event.request, { cache: "no-cache" });
      if (response && response.ok) {
        const copy = response.clone();
        caches.open(CACHE).then(cache => cache.put(event.request, copy));
      }
      return response;
    } catch (err) {
      const cached = await caches.match(event.request, { ignoreSearch: true });
      if (cached) return cached;
      if (event.request.mode === "navigate") {
        const shell = await caches.match("index.html");
        if (shell) return shell;
      }
      throw err;
    }
  })());
});
