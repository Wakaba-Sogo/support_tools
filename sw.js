// 登校ナビのService Worker。ページ本体は「まず通信して、だめなら前回の保存分」を使う(更新がすぐ届くようにするため)。
// 列車の情報(Workerへの通信)は保存しない。古い情報を見せないため。
const CACHE = "tsugaku-v2";
const SHELL = ["./", "index.html", "manifest.webmanifest", "icon-192.png", "favicon.ico", "logo-64.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}));
  self.skipWaiting();
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
