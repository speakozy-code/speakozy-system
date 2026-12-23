// This address used to host the old Speakozy system, which writes the same database as the new one.
// Retire it: drop any old service worker + caches, then send everyone to the new system.
(async () => {
  try {
    if ("serviceWorker" in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(registrations.map((registration) => registration.unregister()));
    }
    if ("caches" in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
    }
  } catch (error) { /* ignore: redirect anyway */ }
  window.location.replace("https://speakozy.web.app/");
})();
