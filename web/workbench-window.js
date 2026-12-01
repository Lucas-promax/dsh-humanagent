self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));

self.addEventListener('message', (event) => {
  const [reply] = event.ports;
  if (event.data?.type !== 'focus-workbench' || !reply) return;
  event.waitUntil((async () => {
    try {
      const scope = new URL(self.registration.scope);
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const tab = windows.find(({ url }) => {
        const page = new URL(url);
        return page.origin === scope.origin && page.pathname === scope.pathname;
      });
      if (!tab) return reply.postMessage(false);
      tab.postMessage({ type: 'dsh-humanagent-focus', taskId: event.data.taskId });
      await tab.focus().catch(() => {});
      reply.postMessage(true);
    } catch {
      reply.postMessage(false);
    } finally {
      reply.close();
    }
  })());
});
