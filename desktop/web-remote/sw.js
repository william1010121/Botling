// The page's own files, so it opens with no network (docs/remote-v1.md). build.mjs puts `VERSION` and `FILES` (each
// file's SHA-256) above this; only those files are ever answered from here: never chat data (that is offline.ts's, in
// IndexedDB), never /ws, nothing of another origin.
//
// One version's files stay together: a new worker takes each file afresh, takes none of them unless every one is the
// one it was built with (a deployment half done is tried again later), keeps them in a cache of its own and only then
// takes over and drops the old cache. A kept answer keeps its headers, so card.html stays under its own policy.
//
// `LAZY` (the formula files) is not taken with the page: each is kept the first time the page asks for it, and a new
// version takes along those an earlier one had kept, so formulas seen once still show offline.
/* global VERSION, FILES, LAZY */
const PREFIX = "botling-page-";
const CACHE = PREFIX + VERSION;

async function sha256(response) {
  const digest = await crypto.subtle.digest("SHA-256", await response.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Keeps a formula file's answer when it is this version's. */
async function keep(cache, name, response) {
  if (response.status === 200 && await sha256(response.clone()) === LAZY[name]) await cache.put(`/${name}`, response.clone());
}

async function lazy(name, request) {
  const cache = await caches.open(CACHE).catch(() => null);
  const kept = await cache?.match(`/${name}`);
  if (kept) return kept;
  const response = await fetch(request);
  // Keeping it may fail (no room): the answer still goes to the page.
  if (cache) await keep(cache, name, response).catch(() => undefined);
  return response;
}

self.addEventListener("install", (event) => event.waitUntil((async () => {
  const cache = await caches.open(CACHE);
  await Promise.all(Object.entries(FILES).map(async ([name, hash]) => {
    const response = await fetch(`/${name}`, { cache: "no-cache" });
    if (response.status !== 200 || await sha256(response.clone()) !== hash) throw new Error(`${name} is not this version's`);
    await cache.put(`/${name}`, response);
  }));
  // One that cannot be had now is kept at its next use: the page itself never waits for these.
  await Promise.all(Object.entries(LAZY).map(async ([name, hash]) => {
    const old = await caches.match(`/${name}`);
    if (!old) return;
    if (await sha256(old.clone()) === hash) await cache.put(`/${name}`, old);
    else await keep(cache, name, await fetch(`/${name}`, { cache: "no-cache" }));
  }).map((done) => done.catch(() => undefined)));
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
  if (Object.hasOwn(LAZY, name)) { event.respondWith(lazy(name, request)); return; }
  if (!Object.hasOwn(FILES, name)) return;
  event.respondWith(caches.open(CACHE).then((cache) => cache.match(`/${name}`)).then((kept) => kept ?? fetch(request), () => fetch(request)));
});
