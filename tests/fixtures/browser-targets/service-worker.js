self.__serviceWorkerMarker = 'service-worker-before-dump';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event =>
  event.waitUntil(self.clients.claim()),
);
self.addEventListener('message', event => {
  console.log('worker request', event.data);
  event.waitUntil(fetch('/worker.js?from=' + event.data));
  setTimeout(() => {
    throw new Error('worker fixture exception');
  }, 0);
});
