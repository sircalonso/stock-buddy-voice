const PAGES = "stock-pages-v2";
const STATIC = "stock-static-v2";
const START_PAGES = ["/", "/inventario", "/envio-fba", "/historial", "/auth"];
const ASSET_RE = /\.(js|mjs|css|png|jpg|svg|ico|woff2?|webmanifest)$/;

// Guarda todos los archivos de la app (también los de las pestañas que aún no se han abierto),
// siguiendo las referencias dentro del HTML y del código.
async function precacheFrom(html, baseUrl) {
  const cache = await caches.open(STATIC);
  const seen = new Set();
  const queue = [];
  const collect = (text, base) => {
    const re = /["'`(]((?:\.{1,2}\/|\/)[^"'`()\s]+\.(?:js|mjs|css))["'`)]/g;
    let m;
    while ((m = re.exec(text))) {
      try {
        const u = new URL(m[1], base);
        if (u.origin !== self.location.origin || seen.has(u.href)) continue;
        seen.add(u.href);
        queue.push(u.href);
      } catch {
        /* ignorar */
      }
    }
  };
  collect(html, baseUrl);
  while (queue.length && seen.size < 400) {
    const href = queue.shift();
    try {
      let res = await cache.match(href);
      if (!res) {
        res = await fetch(href);
        if (!res.ok) continue;
        await cache.put(href, res.clone());
      }
      if (/\.m?js$/.test(href)) collect(await res.text(), href);
    } catch {
      /* sin conexión */
    }
  }
}

async function cachePage(path) {
  const res = await fetch(path, { credentials: "same-origin" });
  if (!res.ok) return;
  const c = await caches.open(PAGES);
  await c.put(path, res.clone());
  await precacheFrom(await res.text(), new URL(path, self.location.origin).href);
}

self.addEventListener("install", (event) => {
  event.waitUntil(Promise.allSettled(START_PAGES.map(cachePage)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) =>
  event.waitUntil(
    (async () => {
      const keep = [PAGES, STATIC];
      const names = await caches.keys();
      await Promise.allSettled(
        names.filter((n) => n.startsWith("stock-") && !keep.includes(n)).map((n) => caches.delete(n)),
      );
      await self.clients.claim();
    })(),
  ),
);

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/_serverFn") || url.pathname.startsWith("/api/") || url.pathname.startsWith("/~oauth")) return;

  // Páginas: primero internet (y se actualizan todas las copias), si no hay, la última copia guardada.
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            event.waitUntil(
              (async () => {
                const c = await caches.open(PAGES);
                await c.put(url.pathname, copy.clone());
                await precacheFrom(await copy.text(), url.href);
                await Promise.allSettled(START_PAGES.filter((p) => p !== url.pathname).map(cachePage));
              })(),
            );
          }
          return res;
        })
        .catch(async () => {
          const c = await caches.open(PAGES);
          return (
            (await c.match(url.pathname)) ||
            (await c.match("/inventario")) ||
            (await c.match("/")) ||
            Response.error()
          );
        }),
    );
    return;
  }

  // Archivos de la app: copia guardada y se refresca por detrás.
  if (ASSET_RE.test(url.pathname)) {
    event.respondWith(
      caches.open(STATIC).then(async (c) => {
        const cached = await c.match(req, { ignoreSearch: true });
        const network = fetch(req)
          .then((res) => {
            if (res.ok) c.put(req, res.clone());
            return res;
          })
          .catch(() => cached || Response.error());
        return cached || network;
      }),
    );
  }
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ("focus" in client) return client.focus();
      }
      return self.clients.openWindow("/");
    }),
  );
});
