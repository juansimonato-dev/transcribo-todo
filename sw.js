// Service worker: deja la app y el motor de voz guardados para usarla sin internet.
const CACHE = 'teleo-v20';
const SHELL = [
  './', 'index.html', 'style.css', 'app.js', 'core.js', 'cloud.js', 'groq.js', 'link.js', 'mic.html', 'mic.js', 'manifest-mic.webmanifest', 'sponsors.json', 'mic-192.png', 'mic-512.png', 'lib/qrcode.js', 'lib/peerjs.min.js', 'worker.js', 'worklet.js',
  'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'lib/transformers.min.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((ks) => Promise.all(ks.filter((k) => (k.startsWith('te-escucho-') || k.startsWith('teleo-')) && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

/* Varios núcleos del procesador (SharedArrayBuffer) exigen que la página esté "aislada"; GitHub Pages no manda esas cabeceras, así que las agrega este service worker. */
function iso(res) {
  if (!res || res.type === 'opaque' || res.status === 0) return res;
  const h = new Headers(res.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'credentialless');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return; // los modelos (Hugging Face) los guarda transformers.js
  const isLib = url.pathname.includes('/lib/');
  e.respondWith((async () => {
    if (isLib) { // motor pesado: caché primero
      const hit = await caches.match(req, { ignoreSearch: true });
      if (hit) return iso(hit);
    }
    try { // el resto: red primero (así se actualiza solo); sin red, lo guardado
      const res = await fetch(req);
      if (res.ok && res.status === 200) (await caches.open(CACHE)).put(req, res.clone());
      return iso(res);
    } catch (err) {
      const hit = await caches.match(req, { ignoreSearch: true });
      if (hit) return iso(hit);
      if (req.mode === 'navigate') { const i = await caches.match('index.html'); return i ? iso(i) : Response.error(); }
      return Response.error();
    }
  })());
});
