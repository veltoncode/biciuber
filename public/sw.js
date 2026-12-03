const CACHE_NAME = "bicitaxi-v6";

const CORE_ASSETS = [
  "/",
  "/manifest.json",
  "/icons/bicitaxi-afua-transparent.png",
];

self.addEventListener("install", (event) => {
  self.skipWaiting();

  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(CORE_ASSETS);
    })
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      caches.keys().then((cacheNames) =>
        Promise.all(
          cacheNames
            .filter((cacheName) => cacheName !== CACHE_NAME)
            .map((cacheName) => caches.delete(cacheName))
        )
      ),
      self.clients.claim(),
    ])
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") {
    return;
  }

  const requestUrl = new URL(event.request.url);

  if (requestUrl.origin !== self.location.origin) {
    return;
  }

  if (event.request.mode === "navigate") {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          const responseCopy = response.clone();

          caches.open(CACHE_NAME).then((cache) => {
            cache.put("/", responseCopy);
          });

          return response;
        })
        .catch(() => caches.match("/"))
    );

    return;
  }

  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      const networkResponse = fetch(event.request)
        .then((response) => {
          if (response.ok) {
            const responseCopy = response.clone();

            caches.open(CACHE_NAME).then((cache) => {
              cache.put(event.request, responseCopy);
            });
          }

          return response;
        })
        .catch(() => cachedResponse);

      return cachedResponse || networkResponse;
    })
  );
});

// ==========================================
// PUSH NOTIFICATIONS
// ==========================================

self.addEventListener("push", (event) => {
  let title = "BiciTaxi";
  const iconUrl = new URL("/icons/bicitaxi-afua-transparent.png", self.location.origin).href;

  let options = {
    body: "Nova atualização recebida.",
    icon: iconUrl,
    badge: iconUrl,
    tag: "bicitaxi-notification",
    data: { url: "/" }
  };

  if (event.data) {
    try {
      const data = event.data.json();
      if (data.title) title = data.title;
      if (data.body) options.body = data.body;
      if (data.icon) {
        options.icon = data.icon.startsWith("http") 
          ? data.icon 
          : new URL(data.icon, self.location.origin).href;
      }
      if (data.badge) {
        options.badge = data.badge.startsWith("http") 
          ? data.badge 
          : new URL(data.badge, self.location.origin).href;
      }
      if (data.tag) options.tag = data.tag;
      if (data.data) options.data = data.data;
    } catch (e) {
      console.error("Error parsing push payload", e);
    }
  }

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  let target = new URL("/", self.location.origin);
  try {
    const candidate = new URL(event.notification.data?.url || "/", self.location.origin);
    if (candidate.origin === self.location.origin && ["/motorista", "/app"].includes(candidate.pathname)) target = candidate;
  } catch { /* Fall back to this origin. */ }
  event.waitUntil((async () => {
    const windows = await clients.matchAll({ type: "window", includeUncontrolled: true });
    const existing = windows.find(client => new URL(client.url).origin === self.location.origin);
    if (existing) {
      if (new URL(existing.url).pathname !== target.pathname) await existing.navigate(target.href);
      await existing.focus();
    } else await clients.openWindow(target.href);
  })());
});
