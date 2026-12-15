// 暖屿 Service Worker：网络优先（本地局域网用），离线时回退缓存
const CACHE = "warmharbor-shell-v30";
self.addEventListener("install", () => {
  self.skipWaiting();
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k.startsWith("warmharbor-") && k !== CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.pathname.startsWith("/api/")) return; // 不缓存 API
  if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return; // 管理台走网络
  // 网络优先：保证改版即时生效；断网时用缓存兜底
  e.respondWith(
    fetch(req).then((res) => {
      if (res && res.status === 200) {
        const copy = res.clone();
        caches.open(CACHE).then((cache) => cache.put(req, copy));
      }
      return res;
    }).catch(() =>
      caches.match(req).then((cached) => cached || caches.match("/index.html"))
    )
  );
});
