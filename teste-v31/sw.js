/* Service worker da Ficha Campo iPhone. Com internet busca a versão nova (até 4 s);
   sem internet usa a cópia guardada, para o app abrir offline. */
const CACHE = 'ficha-campo-iphone-teste-v31-iphone-teste-v32';
const CORE = ['./', './index.html', './pwa-bridge.js', './html2pdf.bundle.min.js', './manifest.webmanifest', './rio_minas_logo_app.png',
  './icons/icon-180.png', './icons/icon-192.png', './icons/icon-512.png', "./logos/arogran_granitos.png", "./logos/britanorte.png", "./logos/granex_do_brasil.png", "./logos/mineracao_marianelli.svg", "./logos/mineracao_sangali.png", "./logos/pemagran.png", "./logos/quartzblue_mineracao.png", "./logos/serra_azul_granitos.png", "./logos/sulcamar.png"];

self.addEventListener('install', e => e.waitUntil(
  caches.open(CACHE).then(c => Promise.all(CORE.map(u => c.add(new Request(u, { cache: 'reload' })).catch(() => {}))))
    .then(() => self.skipWaiting())
));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('ficha-campo-iphone-teste-v31-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim())
));
self.addEventListener('message', e => { if (e.data === 'skipWaiting') self.skipWaiting(); });

function fromNetwork(req) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), 4000);
    fetch(req).then(r => {
      clearTimeout(t);
      if (r && r.ok && new URL(req.url).origin === self.location.origin) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      resolve(r);
    }, err => { clearTimeout(t); reject(err); });
  });
}
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;           // avisos, mapas etc.: direto na internet
  e.respondWith(
    fromNetwork(req).catch(() => caches.match(req, { ignoreSearch: true })
      .then(hit => hit || (req.mode === 'navigate' ? caches.match('./index.html') : Response.error())))
  );
});
