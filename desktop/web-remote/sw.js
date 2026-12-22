// The page's own files, so it opens with no network (docs/remote-v1.md). build.mjs puts `VERSION` and `FILES` (each
// file's SHA-256) above this; only those files are ever answered from here: never chat data (that is offline.ts's, in
// IndexedDB), never /ws, nothing of another origin.
//
// One version's files stay together: a new worker takes each file afresh, takes none of them unless every one is the
// one it was built with (a deployment half done is tried again later), keeps them in a cache of its own and only then
// takes over and drops the old cache. A kept answer keeps its headers, so card.html stays under its own policy.
/* global VERSION, FILES */
const PREFIX = "botling-page-";
const CACHE = PREFIX + VERSION;

async function sha256(response) {
  const digest = await crypto.subtle.digest("SHA-256", await response.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

self.addEventListener("install", (event) => event.waitUntil((async () => {
  const cache = await caches.open(CACHE);
  await Promise.all(Object.entries(FILES).map(async ([name, hash]) => {
    const response = await fetch(`/${name}`, { cache: "no-cache" });
    if (response.status !== 200 || await sha256(response.clone()) !== hash) throw new Error(`${name} is not this version's`);
    await cache.put(`/${name}`, response);
  }));
  await self.skipWaiting();
})()));

self.addEventListener("activate", (event) => event.waitUntil((async () => {
  for (const name of await caches.keys()) if (name.startsWith(PREFIX) && name !== CACHE) await caches.delete(name);
  await self.clients.claim();
})()));

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  if (!Object.hasOwn(FILES, name)) return;
  event.respondWith(caches.open(CACHE).then((cache) => cache.match(`/${name}`)).then((kept) => kept ?? fetch(request), () => fetch(request)));
});
