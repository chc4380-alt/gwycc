// 선생님 휴대폰 알림. 서버는 내용 없는 신호만 보내고, 문구는 여기서 서버 상태를 읽어 만든다.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => e.waitUntil((async () => {
  let title = '🎤 노래방 신청', body = '승인 화면을 확인해 주세요';
  try {
    const r = await fetch('/api/state', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error('status ' + r.status);
    const list = (await r.json()).karaokeRequests.filter(x => x.status === 'pending');
    if (list.length) body = list.map(x => `${x.booth} · ${x.name} · ${x.headcount}명`).join('\n');
    else { title = '들락날락 알림'; body = '지금 기다리는 신청이 없습니다 (처리됐거나 시험 알림)'; }
  } catch (err) { /* 읽지 못해도 알림은 반드시 띄운다 */ }
  await self.registration.showNotification(title, {
    body, icon: '/approve-icon.png', tag: 'karaoke', renotify: true, vibrate: [300, 150, 300],
  });
})()));

self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const win = wins.find(w => new URL(w.url).pathname === '/approve.html');
    if (win) return win.focus();
    return self.clients.openWindow('/approve.html');
  })());
});
