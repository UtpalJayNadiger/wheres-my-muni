self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

function notificationTargetUrl(dataUrl) {
  try {
    const url = new URL(dataUrl || '/', self.location.origin);
    return url.origin === self.location.origin ? url.href : self.location.origin + '/';
  } catch {
    return self.location.origin + '/';
  }
}

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const targetUrl = notificationTargetUrl(event.notification.data?.url);
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find(client => new URL(client.url).origin === self.location.origin);
    if (existing) {
      try {
        const client = await existing.navigate(targetUrl);
        return (client || existing).focus();
      } catch {
        // The window can close or reject navigation between matchAll() and navigate().
      }
    }
    return self.clients.openWindow(targetUrl);
  })());
});
