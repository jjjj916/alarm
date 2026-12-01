'use strict';

/*
 * 중요: 푸시를 받으면 "항상" 알림을 표시합니다.
 * iOS Safari/Chrome은 알림 없이 끝나는 푸시가 몇 번 쌓이면 푸시 구독을 끊어 버립니다.
 * (이전 버전은 알람을 끈 직후 도착한 푸시를 알림 없이 무시해서 이후 푸시가 오지 않는 문제가 있었습니다.)
 */

const CACHE_NAME = 'smart-clock-v20261201-a';

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME && k !== 'alarm-state').map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  // 화면(index.html)이 백그라운드에서 울릴 때: 진동·소리가 있는 알림을 함께 띄움
  if (data.type === 'TRIGGER_BG_VIBRATION' && data.payload) {
    const p = data.payload;
    event.waitUntil(self.registration.showNotification(p.title || '⏰ 알람', {
      body: p.body || '알람 시간입니다.', icon: './icon-192.png', badge: './icon-192.png',
      tag: `alarm-${p.alarmId || 'ring'}-page`, renotify: true, requireInteraction: true, silent: false,
      vibrate: [800, 200, 800, 200, 800, 200, 800],
      data: Object.assign({ type: p.alarmId === 'timer' ? 'timer' : 'alarm' }, p)
    }));
    return;
  }
  if (data.type === 'STOP_INFINITE_PUSH') {
    event.waitUntil(self.registration.getNotifications().then((list) => list.forEach((n) => n.close())));
    return;
  }
  if (data.type === 'CLOSE_ALARM_NOTIFICATIONS') {
    event.waitUntil(
      self.registration.getNotifications().then((list) => list.forEach((n) => {
        if (!data.alarmId || (n.data && String(n.data.alarmId) === String(data.alarmId))) n.close();
      }))
    );
  }
});

function isIOSWorker() {
  const ua = self.navigator.userAgent || '';
  return /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && /Safari/.test(ua) && !/Chrome|Firefox|Edg/.test(ua));
}

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { title: '⏰ 알람', body: event.data ? event.data.text() : '알람 시간입니다.' };
  }

  event.waitUntil((async () => {
    const options = {
      body: payload.body || '알람 시간입니다.',
      icon: './icon-192.png',
      badge: './icon-192.png',
      tag: payload.tag || `alarm-${payload.alarmId || 'ring'}-${payload.at || Date.now()}`,
      renotify: true,
      silent: false,
      requireInteraction: true,
      vibrate: [800, 200, 800, 200, 800, 200, 800],
      timestamp: Number(payload.at) || Date.now(),
      data: payload
    };
    if (!isIOSWorker()) {
      options.actions = [{ action: 'dismiss', title: '✕ 알람 끄기' }];
    }
    // 반드시 알림을 먼저 띄웁니다.
    await self.registration.showNotification(payload.title || '⏰ 알람', options);
    if (isAlarmPayload(payload)) await logAlarmEvent({ k: 'push', id: payload.alarmId || '', name: payload.name || '', at: Number(payload.at) || 0, lvl: Number(payload.snoozeLevel) || 0 });

    const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of allClients) client.postMessage({ type: 'PUSH_ALARM_TRIGGER', payload });
  })());
});

// 알람 기록: 휴대폰이 푸시를 받았는지 / 알림에서 어떻게 처리했는지 (앱의 '최근 알람 결과'에서 읽음)
async function logAlarmEvent(ev) {
  try {
    const c = await caches.open('alarm-state');
    const old = await c.match('/__log');
    let list = old ? await old.json().catch(() => []) : [];
    if (!Array.isArray(list)) list = [];
    list.push(Object.assign({ t: Date.now(), src: 'sw' }, ev));
    list = list.filter((x) => Date.now() - Number(x.t || 0) < 8 * 86400000).slice(-200);
    await c.put('/__log', new Response(JSON.stringify(list), { headers: { 'Content-Type': 'application/json' } }));
  } catch (e) {}
}
function isAlarmPayload(p) { return p && p.type !== 'timer' && p.type !== 'test'; }

// 앱이 닫힌 채 알림에서 끈 경우, 나중에 앱이 열렸을 때 다시 울리지 않도록 기록
async function recordDismiss(alarmId) {
  try {
    const c = await caches.open('alarm-state');
    const old = await c.match('/__dismissed');
    let list = old ? await old.json().catch(() => []) : [];
    if (!Array.isArray(list)) list = [];
    list.push({ alarmId: alarmId || '', at: Date.now() });
    list = list.filter((x) => Date.now() - Number(x.at || 0) < 6 * 60 * 60 * 1000).slice(-20);
    await c.put('/__dismissed', new Response(JSON.stringify(list), { headers: { 'Content-Type': 'application/json' } }));
  } catch (e) {}
}

async function sendDismiss(alarmId) {
  const sub = await self.registration.pushManager.getSubscription();
  if (!sub) return;
  await fetch('/api/push?action=dismiss', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ subscription: sub.toJSON(), alarmId: alarmId || '' })
  }).catch(() => {});
}

self.addEventListener('notificationclick', (event) => {
  const payload = event.notification.data || {};
  event.notification.close();

  if (event.action === 'dismiss') {
    event.waitUntil((async () => {
      const list = await self.registration.getNotifications();
      list.forEach((n) => { if (!n.data || String(n.data.alarmId) === String(payload.alarmId)) n.close(); });
      const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of allClients) client.postMessage({ type: 'ALARM_DISMISSED_FROM_PUSH', alarmId: payload.alarmId || '' });
      await recordDismiss(payload.alarmId);
      if (isAlarmPayload(payload)) await logAlarmEvent({ k: 'ndismiss', id: payload.alarmId || '' });
      await sendDismiss(payload.alarmId);
    })());
    return;
  }

  if (payload.type === 'test') {
    event.waitUntil((async () => {
      const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (allClients.length) { try { await allClients[0].focus(); } catch (e) {} }
      else await self.clients.openWindow('/');
    })());
    return;
  }

  event.waitUntil((async () => {
    if (isAlarmPayload(payload)) await logAlarmEvent({ k: 'nopen', id: payload.alarmId || '' });
    let targetUrl;
    if (payload.type === 'timer') {
      targetUrl = `/?${new URLSearchParams({ triggerTimer: '1', timerMs: String(payload.totalMs || 0) })}`;
    } else {
      const params = new URLSearchParams({
        triggerAlarm: '1',
        alarmId: payload.alarmId || '',
        name: payload.name || '알람',
        group: payload.group || '',
        time: payload.time || '',
        sound: payload.sound !== undefined ? String(payload.sound) : '0',
        isRepeating: payload.isRepeating ? '1' : '0',
        snoozeInterval: String(payload.snoozeInterval || 5),
        snoozeCount: String(payload.snoozeCount || 3),
        remainingSnooze: String(payload.remainingSnooze ?? 3),
        snoozeLevel: String(payload.snoozeLevel || 0),
        scheduleKey: payload.scheduleKey || ''
      });
      targetUrl = `/?${params.toString()}`;
    }
    const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of allClients) {
      client.postMessage({ type: 'PUSH_ALARM_TRIGGER', payload, fromClick: true });
      if ('focus' in client) { await client.focus(); return; }
    }
    if (self.clients.openWindow) await self.clients.openWindow(targetUrl);
  })());
});

// 알림을 밀어서 지운 경우 (알람은 끄지 않은 상태)
self.addEventListener('notificationclose', (event) => {
  const payload = (event.notification && event.notification.data) || {};
  if (isAlarmPayload(payload) && payload.alarmId) event.waitUntil(logAlarmEvent({ k: 'nclose', id: payload.alarmId }));
});
