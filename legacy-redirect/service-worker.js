// Kill switch for the retired old Speakozy system: a browser that still has the old app's service worker
// fetches this on its next visit, which removes the old cached app and sends the page to the new system.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.map((key) => caches.delete(key)));
    await self.registration.unregister();
    const clients = await self.clients.matchAll({ type: "window" });
    clients.forEach((client) => { try { client.navigate("https://speakozy.web.app/"); } catch (error) { /* ignore */ } });
  })());
});
