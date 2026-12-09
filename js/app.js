// 메인 앱 로직

// 유틸리티 함수
function formatPrice(price) {
    return new Intl.NumberFormat('ko-KR').format(price) + '원';
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

function showToast(message) {
    const toast = document.getElementById('toast');
    toast.textContent = message;
    toast.classList.add('show');

    setTimeout(() => {
        toast.classList.remove('show');
    }, 2000);
}

// 날짜 표시
function updateDateDisplay() {
    const today = new Date();
    const options = { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' };
    document.getElementById('today-date').textContent = today.toLocaleDateString('ko-KR', options);
}

// 뷰 전환
function switchView(viewId) {
    // 모든 뷰 숨기기
    document.querySelectorAll('.view').forEach(view => {
        view.classList.remove('active');
    });

    // 선택된 뷰 표시
    document.getElementById(viewId).classList.add('active');

    // 네비게이션 버튼 상태 업데이트
    document.querySelectorAll('.nav-btn').forEach(btn => {
        btn.classList.remove('active');
        if (btn.dataset.view === viewId) {
            btn.classList.add('active');
        }
    });

    // 헤더 타이틀 업데이트
    const titles = {
        'seats-view': '좌석',
        'sales-view': '매출',
        'menu-view': '메뉴설정',
        'seat-config-view': '설정'
    };
    document.getElementById('header-title').textContent = titles[viewId] || '좌석';

    // 설정 화면을 벗어나면 보류했던 다른 기기의 좌석 변경 적용
    if (viewId !== 'seat-config-view') {
        SeatManager.applyPendingSeats();
    }

    // 뷰별 렌더링
    if (viewId === 'seats-view') {
        renderSeatsView();
        renderBusinessStatus();
    } else if (viewId === 'sales-view') {
        renderSalesView();
    } else if (viewId === 'menu-view') {
        renderMenuList();
    } else if (viewId === 'seat-config-view') {
        renderSeatConfigView();
    }
}

// 네비게이션 이벤트 초기화
function initNavigation() {
    document.querySelectorAll('.nav-btn').forEach(btn => {
        btn.onclick = () => {
            const viewId = btn.dataset.view;
            if (viewId) {
                switchView(viewId);
            }
        };
    });
}

// 초기 데이터 로드가 끝났는지 (그 전에는 실시간 갱신으로 화면을 그리지 않음)
let appReady = false;

// 실시간 데이터가 바뀌면 보고 있는 화면 갱신
function onDataChanged() {
    if (!appReady) return;

    const activeView = document.querySelector('.view.active');
    const viewId = activeView ? activeView.id : '';

    if (viewId === 'seats-view') {
        renderSeatsView();
        renderBusinessStatus();
    } else if (viewId === 'menu-view') {
        renderMenuList();
    }

    refreshOrderModal();
}

// 날짜별 데이터 구독 (좌석, 주문, 영업 상태)
function subscribeDailyData(date) {
    return Promise.all([
        SeatManager.subscribe(date),
        OrderManager.subscribe(date),
        BusinessManager.subscribe(date)
    ]);
}

// 오프라인 배너
function updateOnlineStatus() {
    const banner = document.getElementById('offline-banner');
    if (!banner) return;
    const offline = isFirebaseConfigured() && !navigator.onLine;
    banner.classList.toggle('show', offline);
}

// 앱 초기화
async function initApp() {
    // 날짜 표시
    updateDateDisplay();

    // Firebase 초기화
    initFirebase();

    // 네비게이션 초기화
    initNavigation();

    // 각 모듈 이벤트 초기화
    initMenuEvents();
    initSeatEvents();
    initOrderEvents();
    initSalesEvents();

    updateOnlineStatus();

    // 데이터 구독 (첫 데이터가 올 때까지 대기)
    await Promise.all([
        MenuManager.subscribe(),
        subscribeDailyData(SeatManager.getTodayDate())
    ]);

    // 매출 월 초기화
    viewMonth = new Date();

    appReady = true;

    // 초기 뷰 렌더링
    renderBusinessStatus();
    renderSeatsView();

    // Firebase 상태 알림
    if (isFirebaseConfigured()) {
        showToast('Firebase 연결됨: 실시간 동기화 모드');
        // 영업 완료를 누르지 않은 지난 날짜 자동 정산
        BusinessManager.settleStaleDays();
    } else {
        showToast('Firebase 미설정: 로컬 저장 모드');
    }
}

// Service Worker 등록
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('./service-worker.js')
            .then(registration => {
                console.log('ServiceWorker 등록 성공:', registration.scope);
            })
            .catch(error => {
                console.log('ServiceWorker 등록 실패:', error);
            });
    });
}

// 날짜 감지 및 리셋
async function checkDateChange() {
    // 디버그를 위해 시스템 시간(new Date) 대신 SeatManager.getTodayDate() 사용
    // 이렇게 하면 setDebugDate로 설정한 날짜를 '현재 시스템 날짜'로 인식하게 됨
    const systemDate = SeatManager.getTodayDate();
    const appDate = SeatManager.currentDate;

    if (systemDate !== appDate) {
        console.log('날짜 변경 감지:', appDate, '->', systemDate);
        showToast('날짜가 변경되어 데이터를 갱신합니다.');

        // 날짜 업데이트
        updateDateDisplay();

        // 새 날짜 데이터로 다시 구독 (아무것도 쓰지 않음: 다른 기기가 이미 시작한 영업을 덮어쓰지 않도록)
        await subscribeDailyData(systemDate);
        SalesManager.setCurrentMonth(new Date());

        // 지난 날짜가 아직 영업 중이면 자동 정산
        BusinessManager.settleStaleDays();

        // 뷰 월도 현재로 리셋
        if (typeof viewMonth !== 'undefined') {
            viewMonth = new Date();
        }

        // UI 갱신
        renderBusinessStatus();
        renderSeatsView();

        // 매출 뷰가 보고 있다면 갱신
        if (document.getElementById('sales-view').classList.contains('active')) {
            renderSalesView();
        }
    }
}

// 앱 시작
document.addEventListener('DOMContentLoaded', () => {
    initApp();

    // 리사이즈 이벤트 (좌석 스케일링)
    window.addEventListener('resize', () => {
        if (typeof updateGridScale === 'function') {
            updateGridScale();
        }
    });

    // 날짜 변경 체크 (1분마다)
    setInterval(checkDateChange, 60000);

    // 백그라운드에서 돌아올 때 체크
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
            checkDateChange();
        }
    });

    // 온라인/오프라인 표시
    window.addEventListener('online', () => {
        updateOnlineStatus();
        showToast('인터넷에 다시 연결되었습니다.');
    });
    window.addEventListener('offline', updateOnlineStatus);
});
