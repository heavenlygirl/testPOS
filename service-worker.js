// Service Worker for POS PWA
// 버전은 index.html의 ?v= 값과 함께 갱신
const VERSION = '1.2.2';
const CACHE_NAME = `pos-cache-v${VERSION}`;
// 서비스워커 위치 기준 상대경로 (GitHub Pages 하위 폴더 대응)
const urlsToCache = [
    './',
    './index.html',
    `./css/style.css?v=${VERSION}`,
    `./js/firebase-config.js?v=${VERSION}`,
    `./js/app.js?v=${VERSION}`,
    `./js/menu.js?v=${VERSION}`,
    `./js/seats.js?v=${VERSION}`,
    `./js/sales.js?v=${VERSION}`,
    `./js/order.js?v=${VERSION}`,
    './manifest.json',
    './icons/apple-touch-icon.png',
    './icons/icon-192.svg',
    './icons/icon-512.svg'
];

// 설치 시 캐시
self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then(cache => {
                console.log('캐시 열기');
                return cache.addAll(urlsToCache);
            })
            .catch(error => {
                console.log('캐시 실패:', error);
            })
    );
    self.skipWaiting();
});

// 활성화 시 이전 캐시 삭제
self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys().then(cacheNames => {
            return Promise.all(
                cacheNames.map(cacheName => {
                    if (cacheName !== CACHE_NAME) {
                        console.log('이전 캐시 삭제:', cacheName);
                        return caches.delete(cacheName);
                    }
                })
            );
        })
    );
    self.clients.claim();
});

// 네트워크 요청 처리 (Network First 전략)
self.addEventListener('fetch', event => {
    // Firebase 요청은 캐시하지 않음
    if (event.request.url.includes('firestore') ||
        event.request.url.includes('firebase') ||
        event.request.url.includes('googleapis')) {
        return;
    }

    // 모든 요청(index.html, CSS, JS 등)을 브라우저 HTTP 캐시 대신 서버에 새 파일이 있는지 확인
    // (바뀌지 않았으면 서버가 304로 짧게 응답하므로 부담이 거의 없음)
    // navigate 요청은 옵션을 붙여 다시 만들 수 없어서 URL로 새 요청을 만듦
    const networkRequest = event.request.mode === 'navigate'
        ? fetch(new Request(event.request.url, { cache: 'no-cache', credentials: 'same-origin' }))
        : fetch(event.request, { cache: 'no-cache' });

    event.respondWith(
        networkRequest
            .then(response => {
                // 성공하면 캐시 업데이트
                if (response.status === 200) {
                    const responseClone = response.clone();
                    caches.open(CACHE_NAME)
                        .then(cache => {
                            cache.put(event.request, responseClone);
                        });
                }
                return response;
            })
            .catch(() => {
                // 오프라인이면 캐시에서 가져오기
                return caches.match(event.request)
                    .then(response => {
                        if (response) {
                            return response;
                        }
                        // 캐시에도 없으면 기본 페이지 반환
                        if (event.request.mode === 'navigate') {
                            return caches.match('./index.html');
                        }
                    });
            })
    );
});
