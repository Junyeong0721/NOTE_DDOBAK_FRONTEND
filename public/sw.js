// 또박 서비스 워커
// - 홈 화면 앱으로 설치할 수 있게 한다 (일부 안드로이드 브라우저는 서비스 워커가 있어야 [앱 설치]를 보여 준다)
// - 서버(집 PC)가 꺼져 있어 화면을 못 받으면 브라우저 오류 대신 안내 화면(offline.html)을 보여 준다
// 화면 파일·API는 캐시하지 않는다: 항상 서버의 최신 버전을 쓴다
const CACHE = 'ddobak-offline-v1'
const OFFLINE = '/offline.html'

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.add(OFFLINE)))
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

const offlinePage = async () => (await caches.match(OFFLINE)) ?? Response.error()

self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate') return // 화면 이동(페이지 열기)만 다룬다
  event.respondWith(
    fetch(event.request)
      .then((res) => (res.status >= 502 && res.status <= 504 ? offlinePage() : res)) // 중간 연결은 됐는데 PC가 응답 없음
      .catch(offlinePage), // 연결 자체가 안 됨
  )
})
