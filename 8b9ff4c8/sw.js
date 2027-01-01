/* The page with no signal (docs/design/web/WEB.md, How it runs: With no signal): the service worker that keeps one
 * whole published build of its own folder on the phone and opens the pages from it. The main address and each protocol
 * folder have their own, and all share one browser storage, so every name here starts with the folder's address. */
"use strict";
const HERE = new URL("./", self.location.href).href;
// The build's commit and each file's hash (tools/web-mirror.sh). The saved copy of it is written after the files, so
// it names a build only once all of it is here.
const LIST = HERE + "build.json";
const WAIT_MS = 3000; // how long an open waits for a newer build; on one weak bar he gets the saved one after this
const GIVE_UP_MS = 60000; // a fetch that hung on a weak signal must not hold up the next one

async function saved() {
  const r = await caches.match(LIST);
  return r ? r.text() : "";
}

// Fetches the published build when it isn't the saved one: every file, each matching its hash, or none.
async function fetchBuild() {
  const signal = AbortSignal.timeout(GIVE_UP_MS);
  const got = await (await fetch(LIST, { cache: "no-store", signal: signal })).text();
  const had = await saved();
  if (got === had) return;
  const next = JSON.parse(got);
  const cache = await caches.open(HERE);
  await cache.addAll(Object.keys(next.files).map(function (f) {
    return new Request(HERE + f + "?v=" + next.build, { cache: "no-store", integrity: next.files[f], signal: signal });
  }));
  await cache.put(LIST, new Response(got));
  // The build before stays until the next one: a page opened from it may still be loading its scripts.
  const keep = ["?v=" + next.build, had && "?v=" + JSON.parse(had).build];
  for (const r of await cache.keys()) {
    if (r.url !== LIST && !keep.includes(new URL(r.url).search)) await cache.delete(r);
  }
}
let fetching = null;
function update() {
  fetching = fetching || fetchBuild().catch(function () { /* no signal: the saved build stays */ })
    .finally(function () { fetching = null; });
  return fetching;
}

// A page opens from the newest whole build, so its scripts always match it. With nothing saved it comes from the network.
async function open(request, file, updated) {
  if (await saved()) {
    await Promise.race([updated, new Promise(function (ok) { setTimeout(ok, WAIT_MS); })]);
    const page = await caches.match(HERE + file + "?v=" + JSON.parse(await saved()).build);
    if (page) return page;
  }
  return fetch(request);
}

self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("message", function (ev) { ev.waitUntil(update()); }); // page.js asks until its own build is saved
self.addEventListener("fetch", function (ev) {
  const url = new URL(ev.request.url);
  const file = url.origin + url.pathname;
  if (!file.startsWith(HERE) || file.slice(HERE.length).includes("/")) return; // another site's, or another folder's
  if (ev.request.mode === "navigate") {
    const updated = update();
    ev.waitUntil(updated);
    ev.respondWith(open(ev.request, file.slice(HERE.length) || "index.html", updated));
  } else {
    ev.respondWith(caches.match(ev.request).then(function (r) { return r || fetch(ev.request); }));
  }
});
