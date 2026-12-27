// 站点外壳缓存：同源 GET 走缓存优先；跨域请求（Supabase 同步、AI 翻译）天然不经过这里。
// 注意：config.js 采用网络优先，用户后来填入 Supabase 公开配置后无需等缓存刷新即可生效。
const CACHE_VERSION = 'stxp-v10';
const SHELL = [
  './', './index.html', './styles.css', './app.js', './ai.js', './core.js', './store.js',
  './sync-core.js', './sync.js', './cloud.js', './demo-data.js', './manifest.webmanifest',
  './icons/favicon.svg', './icons/icon-192.png', './icons/icon-512.png', './icons/maskable-512.png', './icons/apple-touch-icon.png'
];

self.addEventListener('install', event => event.waitUntil(
  caches.open(CACHE_VERSION).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting())
));

self.addEventListener('activate', event => event.waitUntil(
  caches.keys()
    .then(keys => Promise.all(keys.filter(key => key !== CACHE_VERSION).map(key => caches.delete(key))))
    .then(() => self.clients.claim())
));

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET' || new URL(event.request.url).origin !== location.origin) return;
  const url = new URL(event.request.url);

  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then(response => { const copy = response.clone(); caches.open(CACHE_VERSION).then(cache => cache.put('./index.html', copy)); return response; })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  if (url.pathname.endsWith('/config.js')) {
    event.respondWith(
      fetch(event.request)
        .then(response => { if (response.ok) { const copy = response.clone(); caches.open(CACHE_VERSION).then(cache => cache.put(event.request, copy)); } return response; })
        .catch(() => caches.match(event.request))
    );
    return;
  }

  // 其余同源静态资源：联网时优先取最新（避免旧 app.js 一直卡在缓存里），离线或请求失败时回退缓存
  event.respondWith(
    fetch(event.request).then(response => {
      if (response.ok) { const copy = response.clone(); caches.open(CACHE_VERSION).then(cache => cache.put(event.request, copy)); }
      return response;
    }).catch(() => caches.match(event.request))
  );
});
