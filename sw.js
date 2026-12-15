/**
 * UniOrg — sw.js
 *
 * This service worker does one job: it receives files and text shared to
 * UniOrg from other apps (for example WhatsApp, through the Android share
 * menu). It caches no part of the app and never answers ordinary page or
 * script requests, so updates to UniOrg reach people exactly as before.
 *
 * Flow:
 *   1. Android posts the shared items to ./share-target (manifest share_target).
 *   2. We keep them in the "uniorg-share-v1" cache, under ./__share/<id>/…
 *   3. We send the browser on to ./index.html?share=<id>.
 *   4. js/share.js reads the items, deletes them, and the dashboard starts
 *      the usual extraction.
 */
'use strict';

const SHARE_CACHE = 'uniorg-share-v1';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'POST') return;
  const url = new URL(req.url);
  if (!url.pathname.endsWith('/share-target')) return;
  event.respondWith(_receiveShare(req));
});

async function _receiveShare(request) {
  const scope = self.registration.scope;            // ends with "/"
  try {
    const form  = await request.formData();
    const files = form.getAll('files').filter(f => f && typeof f === 'object' && f.size > 0);
    const text  = ['title', 'text', 'url']
      .map(k => (form.get(k) || '').toString().trim())
      .filter(Boolean)
      .filter((v, i, arr) => arr.indexOf(v) === i)
      .join('\n');

    const cache = await caches.open(SHARE_CACHE);
    for (const key of await cache.keys()) await cache.delete(key);   // one share at a time

    const id    = Date.now().toString(36);
    const base  = `${scope}__share/${id}/`;
    const items = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      await cache.put(base + i, new Response(f, {
        headers: { 'Content-Type': f.type || 'application/octet-stream' },
      }));
      items.push({ key: base + i, name: f.name || `shared-${i + 1}`, type: f.type || '' });
    }
    await cache.put(base + 'manifest', new Response(
      JSON.stringify({ id, at: Date.now(), files: items, text }),
      { headers: { 'Content-Type': 'application/json' } }
    ));

    return Response.redirect(`${scope}index.html?share=${id}`, 303);
  } catch (err) {
    return Response.redirect(`${scope}index.html?share=error`, 303);
  }
}
