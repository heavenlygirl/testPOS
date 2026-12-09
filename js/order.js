// 주문/결제 관리 모듈

const ALREADY_GONE = 'ORDER_ALREADY_GONE';

// 주문 항목에 수량 변화를 적용한 새 항목 배열을 만든다 (0 이하는 제거)
function applyQuantityDelta(items, menu, delta) {
    const next = (items || []).map(item => ({ ...item }));
    const existing = next.find(item => item.menuId === menu.id);

    if (existing) {
        existing.quantity += delta;
    } else if (delta > 0) {
        next.push({
            menuId: menu.id,
            name: menu.name,
            price: menu.price,
            quantity: delta
        });
    }

    return next.filter(item => item.quantity > 0);
}

function sumItems(items) {
    return items.reduce((sum, item) => sum + (item.price * item.quantity), 0);
}

const OrderManager = {
    orders: {},  // seatId -> order
    currentSeatId: null,
    date: '',
    _unsubscribe: null,

    // 주문 문서 ID
    docId(seatId) {
        return `${this.date}_${seatId}`;
    },

    // 오늘 진행 중 주문 실시간 구독 (Firebase) / 로컬 로드
    subscribe(date) {
        this.date = date;

        if (!isFirebaseConfigured()) {
            return this.loadOrders(date);
        }
        if (this._unsubscribe) this._unsubscribe();

        const query = db.collection('orders')
            .where('date', '==', date)
            .where('status', '==', 'active');

        const { unsubscribe, ready } = listenFirestore(query, snapshot => {
            const orders = {};
            snapshot.docs.forEach(doc => {
                const data = doc.data();
                orders[data.seatId] = { id: doc.id, ...data };
            });
            this.orders = orders;
        }, '주문');

        this._unsubscribe = unsubscribe;
        return ready;
    },

    // 주문 목록 불러오기 (로컬 모드)
    async loadOrders(date = SeatManager.getTodayDate()) {
        this.date = date;
        this.orders = LocalStorage.get(`orders_${date}`) || {};
        return this.orders;
    },

    // 좌석별 주문 가져오기
    getOrderBySeat(seatId) {
        return this.orders[seatId] || null;
    },

    // 메뉴 수량 변경 (delta: +1 / -1). 성공하면 남은 항목 수, 실패하면 null
    async changeItemQuantity(seatId, menu, delta) {
        // 영업 중이 아니면 주문 불가
        if (BusinessManager.status !== 'open') {
            showToast('영업을 먼저 시작해주세요.');
            return null;
        }

        if (!isFirebaseConfigured()) {
            const order = this.orders[seatId];
            const items = applyQuantityDelta(order?.items, menu, delta);
            if (items.length === 0) {
                delete this.orders[seatId];
            } else {
                this.orders[seatId] = {
                    seatId: seatId,
                    date: this.date,
                    status: 'active',
                    ...order,
                    items: items,
                    totalPrice: sumItems(items),
                    updatedAt: new Date().toISOString()
                };
            }
            this.saveToLocal();
            return items.length;
        }

        if (!requireOnline()) return null;

        // Firebase의 최신 주문 위에 수량을 반영 (다른 기기와 동시에 눌러도 안전)
        const ref = db.collection('orders').doc(this.docId(seatId));
        let remaining = 0;
        try {
            await db.runTransaction(async tx => {
                const doc = await tx.get(ref);
                const order = doc.exists ? doc.data() : null;
                const items = applyQuantityDelta(order?.items, menu, delta);
                remaining = items.length;

                if (items.length === 0) {
                    if (doc.exists) tx.delete(ref);
                    return;
                }

                tx.set(ref, {
                    seatId: seatId,
                    date: this.date,
                    ...order,
                    status: 'active',
                    items: items,
                    totalPrice: sumItems(items),
                    updatedAt: new Date().toISOString()
                });
            });
            return remaining;
        } catch (error) {
            console.error('주문 저장 실패:', error);
            showToast('주문 저장 실패: ' + error.message);
            return null;
        }
    },

    // 좌석 주문 전체 취소. 성공하면 true
    async cancelOrder(seatId) {
        if (!isFirebaseConfigured()) {
            delete this.orders[seatId];
            this.saveToLocal();
            return true;
        }

        if (!requireOnline()) return false;

        try {
            await db.collection('orders').doc(this.docId(seatId)).delete();
            return true;
        } catch (error) {
            console.error('주문 취소 실패:', error);
            showToast('주문 취소 실패: ' + error.message);
            return false;
        }
    },

    // 결제 완료 처리. { ok, message }
    async completePayment(seatId, seatName) {
        const now = new Date();
        const paidAt = now.toISOString();
        const timeStr = now.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });

        if (!isFirebaseConfigured()) {
            const order = this.orders[seatId];
            if (!order) return { ok: false, message: '주문 내역이 없습니다.' };

            BusinessManager.addLocalPayment({
                ...order,
                seatName: seatName,
                status: 'paid',
                paidAt: paidAt,
                time: timeStr
            });
            delete this.orders[seatId];
            this.saveToLocal();
            return { ok: true };
        }

        if (!requireOnline()) return { ok: false };

        // 주문이 아직 남아 있을 때만 결제 기록 추가 + 주문 삭제를 한 번에 처리
        const orderRef = db.collection('orders').doc(this.docId(seatId));
        const paymentRef = db.collection('paymentHistory').doc();

        try {
            await db.runTransaction(async tx => {
                const doc = await tx.get(orderRef);
                if (!doc.exists || !(doc.data().items || []).length) {
                    throw new Error(ALREADY_GONE);
                }

                tx.set(paymentRef, {
                    ...doc.data(),
                    seatName: seatName,
                    status: 'paid',
                    paidAt: paidAt,
                    time: timeStr
                });
                tx.delete(orderRef);
            });
            return { ok: true };
        } catch (error) {
            if (error.message === ALREADY_GONE) {
                return { ok: false, message: '이미 다른 기기에서 결제되었거나 취소된 주문입니다.' };
            }
            console.error('결제 처리 실패:', error);
            return { ok: false, message: '결제 실패: ' + error.message };
        }
    },

    // 로컬 저장 (로컬 모드)
    saveToLocal() {
        LocalStorage.set(`orders_${this.date}`, this.orders);
    },

    // 현재 활성 주문 총액
    getActiveOrdersTotal() {
        return Object.values(this.orders).reduce((sum, order) => {
            return sum + (order.totalPrice || 0);
        }, 0);
    },

    // 미결제 주문이 있는지 확인
    hasActiveOrders() {
        return Object.keys(this.orders).length > 0;
    }
};

// 영업 상태 관리 모듈
const BusinessManager = {
    status: 'closed',  // closed | open | settled
    todayPayments: [], // 오늘 결제 내역
    todayTotal: 0,     // 오늘 총 매출
    date: '',
    _unsubStatus: null,
    _unsubPayments: null,

    // 영업 상태 + 오늘 결제 내역 실시간 구독 (Firebase) / 로컬 로드
    subscribe(date) {
        this.date = date;

        if (!isFirebaseConfigured()) {
            this.loadFromLocal(date);
            return Promise.resolve();
        }
        if (this._unsubStatus) this._unsubStatus();
        if (this._unsubPayments) this._unsubPayments();

        const status = listenFirestore(db.collection('businessStatus').doc(date), doc => {
            this.status = doc.exists ? (doc.data().status || 'closed') : 'closed';
        }, '영업 상태');

        // 결제는 건별 문서로 쌓이므로 여러 기기가 동시에 결제해도 유실되지 않음
        const payments = listenFirestore(
            db.collection('paymentHistory').where('date', '==', date),
            snapshot => {
                this.todayPayments = snapshot.docs
                    .map(doc => ({ id: doc.id, ...doc.data() }))
                    .sort((a, b) => (a.paidAt || '').localeCompare(b.paidAt || ''));
                this.todayTotal = this.todayPayments.reduce((sum, p) => sum + (p.totalPrice || 0), 0);
            },
            '결제 내역'
        );

        this._unsubStatus = status.unsubscribe;
        this._unsubPayments = payments.unsubscribe;
        return Promise.all([status.ready, payments.ready]);
    },

    loadFromLocal(date = this.date) {
        const data = LocalStorage.get(`business_${date}`) || {};
        this.status = data.status || 'closed';
        this.todayPayments = data.payments || [];
        this.todayTotal = data.totalSales || 0;
    },

    saveToLocal() {
        LocalStorage.set(`business_${this.date}`, {
            status: this.status,
            payments: this.todayPayments,
            totalSales: this.todayTotal,
            updatedAt: new Date().toISOString()
        });
    },

    // 영업 상태 저장. 성공하면 true
    async setStatus(status) {
        if (!isFirebaseConfigured()) {
            this.status = status;
            this.saveToLocal();
            return true;
        }

        try {
            // 상태만 저장 (예전 버전이 쓰던 결제 배열은 정리)
            await db.collection('businessStatus').doc(this.date).set({
                status: status,
                date: this.date,
                updatedAt: new Date().toISOString(),
                payments: firebase.firestore.FieldValue.delete(),
                totalSales: firebase.firestore.FieldValue.delete()
            }, { merge: true });
            return true;
        } catch (error) {
            console.error('영업 상태 저장 실패:', error);
            showToast('영업 상태 저장 실패: ' + error.message);
            return false;
        }
    },

    // 영업 시작
    async startBusiness() {
        if (!requireOnline()) return false;
        if (!isFirebaseConfigured()) {
            this.todayPayments = [];
            this.todayTotal = 0;
        }
        if (!await this.setStatus('open')) return false;
        showToast('영업을 시작합니다!');
        return true;
    },

    // 영업 완료 (정산)
    async endBusiness() {
        if (!requireOnline()) return false;

        // 미결제 주문 확인 (총액이 0보다 클 때만 확인)
        const activeTotal = OrderManager.getActiveOrdersTotal();
        if (OrderManager.hasActiveOrders() && activeTotal > 0) {
            const confirmed = confirm(`미결제 주문이 ${formatPrice(activeTotal)} 있습니다. 영업을 종료하시겠습니까?`);
            if (!confirmed) return false;
        }

        // 매출을 먼저 저장하고 상태를 바꿈 (매출 저장 실패 시 영업 중으로 남아 자동 정산이 다시 시도)
        try {
            await SalesManager.saveDailySales(this.date, this.todayPayments);
        } catch (error) {
            console.error('일별 매출 저장 실패:', error);
            showToast('매출 저장 실패: ' + error.message);
            return false;
        }

        if (!await this.setStatus('settled')) return false;
        showToast('영업이 완료되었습니다!');
        return true;
    },

    // 영업 재시작
    async restartBusiness() {
        if (!requireOnline()) return false;
        if (!await this.setStatus('open')) return false;
        showToast('영업을 다시 시작합니다!');
        return true;
    },

    // 결제 추가 (로컬 모드 전용, Firebase 모드는 paymentHistory 구독이 계산)
    addLocalPayment(payment) {
        this.todayPayments.push(payment);
        this.todayTotal += payment.totalPrice;
        this.saveToLocal();
    },

    // 오늘 결제 내역과 영업 상태 초기화 (오늘 매출 삭제 시)
    async clearToday() {
        if (!isFirebaseConfigured()) {
            this.todayPayments = [];
            this.todayTotal = 0;
            this.status = 'closed';
            this.saveToLocal();
            return;
        }

        const snapshot = await db.collection('paymentHistory').where('date', '==', this.date).get();
        await deleteDocRefs(snapshot.docs.map(doc => doc.ref));
        if (!await this.setStatus('closed')) {
            throw new Error('영업 상태 저장 실패');
        }
    },

    // 영업 완료를 누르지 않은 지난 날짜를 결제 기록으로 자동 정산
    async settleStaleDays() {
        if (!isFirebaseConfigured() || !navigator.onLine) return;

        try {
            const snapshot = await db.collection('businessStatus').where('status', '==', 'open').get();
            const staleDocs = snapshot.docs.filter(doc => doc.id < this.date);
            let settledCount = 0;

            for (const doc of staleDocs) {
                const date = doc.id;
                const paymentsSnap = await db.collection('paymentHistory').where('date', '==', date).get();
                const payments = paymentsSnap.docs
                    .map(d => d.data())
                    .sort((a, b) => (a.paidAt || '').localeCompare(b.paidAt || ''));

                await SalesManager.saveDailySales(date, payments);
                await doc.ref.set({
                    status: 'settled',
                    date: date,
                    autoSettled: true,
                    updatedAt: new Date().toISOString()
                }, { merge: true });

                settledCount++;
                console.log(`자동 정산 완료: ${date} (${payments.length}건)`);
            }

            if (settledCount > 0) {
                showToast(`영업 완료를 누르지 않은 ${settledCount}일치 매출을 자동 정산했습니다.`);
                if (document.getElementById('sales-view').classList.contains('active')) {
                    renderSalesView();
                }
            }
        } catch (error) {
            console.error('자동 정산 실패:', error);
        }
    },

    // 오늘 매출 메뉴별 집계
    getTodayItemsSummary() {
        const summary = {};

        this.todayPayments.forEach(payment => {
            payment.items.forEach(item => {
                if (!summary[item.menuId]) {
                    summary[item.menuId] = {
                        menuId: item.menuId,
                        name: item.name,
                        quantity: 0,
                        total: 0
                    };
                }
                summary[item.menuId].quantity += item.quantity;
                summary[item.menuId].total += item.price * item.quantity;
            });
        });

        return Object.values(summary);
    }
};

// 영업 상태 UI 렌더링
function renderBusinessStatus() {
    const container = document.getElementById('business-status-bar');
    if (!container) return;

    const status = BusinessManager.status;
    const total = BusinessManager.todayTotal;

    let statusText = '';
    let statusClass = '';
    let buttonHtml = '';
    let salesHtml = '';

    switch (status) {
        case 'closed':
            statusText = '영업 전';
            statusClass = 'closed';
            buttonHtml = '<button class="btn success" onclick="handleStartBusiness()">영업 시작</button>';
            break;
        case 'open':
            statusText = '영업 중';
            statusClass = 'open';
            salesHtml = `
                <div class="current-sales">
                    <div class="current-sales-label">현재 매출</div>
                    <div class="current-sales-value">${formatPrice(total)}</div>
                </div>
            `;
            buttonHtml = '<button class="btn warning" onclick="handleEndBusiness()">영업 완료</button>';
            break;
        case 'settled':
            statusText = '정산 완료';
            statusClass = 'settled';
            salesHtml = `
                <div class="current-sales">
                    <div class="current-sales-label">오늘 총 매출</div>
                    <div class="current-sales-value">${formatPrice(total)}</div>
                </div>
            `;
            buttonHtml = '<button class="btn primary" onclick="handleRestartBusiness()">다시 시작</button>';
            break;
    }

    container.innerHTML = `
        <div class="business-status-info">
            <div class="business-status-label">영업 상태</div>
            <div class="business-status-value ${statusClass}">${statusText}</div>
        </div>
        ${salesHtml}
        ${buttonHtml}
    `;
}

// 영업 시작 핸들러
async function handleStartBusiness() {
    if (await BusinessManager.startBusiness()) {
        renderBusinessStatus();
        renderSeatsView();
    }
}

// 영업 완료 핸들러
async function handleEndBusiness() {
    if (await BusinessManager.endBusiness()) {
        renderBusinessStatus();
        renderSeatsView();
    }
}

// 영업 재시작 핸들러
async function handleRestartBusiness() {
    if (await BusinessManager.restartBusiness()) {
        renderBusinessStatus();
        renderSeatsView();
    }
}

// 현재 선택된 좌석
let currentSeat = null;
// 주문 창을 연 좌석에 주문이 있었는지 (다른 기기에서 결제/취소 감지용)
let currentSeatHadOrder = false;
// 이 기기에서 주문 변경 중인지 (내 변경으로 주문이 사라진 경우 구분)
let orderActionPending = false;

function isOrderModalOpen() {
    return document.getElementById('order-modal').classList.contains('active');
}

// 주문 모달 열기
function openOrderModal(seat) {
    // 영업 중이 아니면 경고
    if (BusinessManager.status !== 'open') {
        showToast('영업을 먼저 시작해주세요.');
        return;
    }
    if (!requireOnline()) return;

    currentSeat = seat;
    OrderManager.currentSeatId = seat.id;
    currentSeatHadOrder = !!OrderManager.getOrderBySeat(seat.id);

    document.getElementById('order-seat-name').textContent = seat.name;
    renderOrderModalContents();

    document.getElementById('order-modal').classList.add('active');
}

function renderOrderModalContents() {
    renderOrderMenuList();
    renderCurrentOrderItems();
    updateOrderTotal();
}

// 실시간 데이터 변경 시 열려 있는 주문 창 갱신
function refreshOrderModal() {
    if (!currentSeat || !isOrderModalOpen()) return;

    const hasOrder = !!OrderManager.getOrderBySeat(currentSeat.id);

    if (!orderActionPending) {
        if (currentSeatHadOrder && !hasOrder) {
            // 다른 기기에서 결제 또는 취소됨
            closePaymentModal();
            closeOrderModal();
            showToast('다른 기기에서 결제 또는 취소된 주문입니다.');
            return;
        }
        currentSeatHadOrder = hasOrder;
    }

    renderOrderModalContents();
}

// 주문 메뉴 목록 렌더링
function renderOrderMenuList() {
    const container = document.getElementById('order-menu-list');
    container.innerHTML = '';

    const availableMenus = MenuManager.getAvailableMenus();

    if (availableMenus.length === 0) {
        container.innerHTML = '<p class="empty-msg">사용 가능한 메뉴가 없습니다.</p>';
        return;
    }

    const order = OrderManager.getOrderBySeat(currentSeat.id);

    availableMenus.forEach(menu => {
        const orderItem = order?.items.find(item => item.menuId === menu.id);
        const quantity = orderItem?.quantity || 0;

        const itemEl = document.createElement('div');
        itemEl.className = 'order-menu-item';
        itemEl.innerHTML = `
            <div class="menu-info">
                <div class="menu-name">${escapeHtml(menu.name)}</div>
                <div class="menu-price">${formatPrice(menu.price)}</div>
            </div>
            <div class="quantity-control">
                <button class="qty-btn" onclick="handleQuantityChange('${menu.id}', -1)">-</button>
                <span class="quantity">${quantity}</span>
                <button class="qty-btn" onclick="handleQuantityChange('${menu.id}', 1)">+</button>
            </div>
        `;
        container.appendChild(itemEl);
    });
}

// 현재 주문 내역 렌더링
function renderCurrentOrderItems() {
    const container = document.getElementById('current-order-items');
    const order = OrderManager.getOrderBySeat(currentSeat.id);

    if (!order || order.items.length === 0) {
        container.innerHTML = '<p style="color: var(--dark-gray); font-size: 0.9rem;">주문 내역이 없습니다.</p>';
        return;
    }

    container.innerHTML = order.items.map(item => `
        <div class="current-order-item">
            <span>${escapeHtml(item.name)} x ${item.quantity}</span>
            <span>${formatPrice(item.price * item.quantity)}</span>
        </div>
    `).join('');
}

// 총액 업데이트
function updateOrderTotal() {
    const order = OrderManager.getOrderBySeat(currentSeat.id);
    const total = order?.totalPrice || 0;
    document.getElementById('order-total-price').textContent = formatPrice(total);
}

// 수량 변경 처리
async function handleQuantityChange(menuId, delta) {
    if (!currentSeat) return;
    const menu = MenuManager.getMenuById(menuId);
    if (!menu) return;

    const seatId = currentSeat.id;
    const order = OrderManager.getOrderBySeat(seatId);
    const orderItem = order?.items.find(item => item.menuId === menuId);
    const currentQty = orderItem?.quantity || 0;
    if (currentQty + delta < 0) return;

    orderActionPending = true;
    let remaining;
    try {
        remaining = await OrderManager.changeItemQuantity(seatId, menu, delta);
    } finally {
        orderActionPending = false;
    }

    renderSeatsView();
    if (!currentSeat || currentSeat.id !== seatId) return;

    // 실시간 반영이 조금 늦게 와도 내 변경을 다른 기기의 취소로 오해하지 않도록 결과로 판단
    if (remaining !== null) {
        currentSeatHadOrder = remaining > 0;
    }
    renderOrderModalContents();
}

// 결제 버튼 클릭
async function handlePayClick() {
    const order = OrderManager.getOrderBySeat(currentSeat.id);

    if (!order) {
        showToast('주문 내역이 없습니다.');
        return;
    }

    // 주문 내역이 0개이거나 0원인 경우 주문 삭제 처리
    if (order.items.length === 0 || order.totalPrice === 0) {
        if (confirm('주문 내역이 없습니다. 해당 좌석의 주문 정보를 초기화하시겠습니까?')) {
            await cancelCurrentOrder('주문 정보가 초기화되었습니다.');
        }
        return;
    }

    if (!requireOnline()) return;

    // 결제 확인 모달 열기
    document.getElementById('payment-summary').innerHTML = order.items.map(item => `
        <div class="current-order-item">
            <span>${escapeHtml(item.name)} x ${item.quantity}</span>
            <span>${formatPrice(item.price * item.quantity)}</span>
        </div>
    `).join('');

    document.getElementById('payment-total-price').textContent = formatPrice(order.totalPrice);
    document.getElementById('payment-modal').classList.add('active');
}

// 결제 확정
async function handleConfirmPayment() {
    if (!currentSeat) return;

    const confirmBtn = document.getElementById('confirm-payment-btn');
    if (confirmBtn.disabled) return; // 중복 클릭 방지
    confirmBtn.disabled = true;

    orderActionPending = true;
    let result;
    try {
        result = await OrderManager.completePayment(currentSeat.id, currentSeat.name);
    } finally {
        orderActionPending = false;
        confirmBtn.disabled = false;
    }

    if (result.ok) {
        showToast('결제가 완료되었습니다!');
        closePaymentModal();
        closeOrderModal();
    } else if (result.message) {
        showToast(result.message);
        // 이미 사라진 주문이면 창을 닫음
        if (!OrderManager.getOrderBySeat(currentSeat.id)) {
            closePaymentModal();
            closeOrderModal();
        }
    }

    renderSeatsView();
    renderBusinessStatus();
}

// 모달 닫기
function closeOrderModal() {
    document.getElementById('order-modal').classList.remove('active');
    currentSeat = null;
    currentSeatHadOrder = false;
}

function closePaymentModal() {
    document.getElementById('payment-modal').classList.remove('active');
}

// 현재 좌석 주문 삭제 후 창 닫기
async function cancelCurrentOrder(successMessage) {
    orderActionPending = true;
    let ok;
    try {
        ok = await OrderManager.cancelOrder(currentSeat.id);
    } finally {
        orderActionPending = false;
    }
    if (!ok) return;

    closeOrderModal();
    renderSeatsView();
    showToast(successMessage);
}

// 주문 취소
async function handleCancelOrder() {
    const order = OrderManager.getOrderBySeat(currentSeat.id);
    if (!order) {
        showToast('취소할 주문 내역이 없습니다.');
        return;
    }

    if (confirm('현재 좌석의 모든 주문 내역을 삭제하시겠습니까?')) {
        await cancelCurrentOrder('주문이 취소되었습니다.');
    }
}

// 주문 이벤트 초기화
function initOrderEvents() {
    document.getElementById('close-order-modal').onclick = closeOrderModal;
    document.getElementById('pay-btn').onclick = handlePayClick;
    document.getElementById('cancel-order-btn').onclick = handleCancelOrder;
    document.getElementById('cancel-payment-btn').onclick = closePaymentModal;
    document.getElementById('confirm-payment-btn').onclick = handleConfirmPayment;

    // 모달 외부 클릭 시 닫기
    document.getElementById('order-modal').onclick = (e) => {
        if (e.target.classList.contains('modal')) {
            closeOrderModal();
        }
    };

    document.getElementById('payment-modal').onclick = (e) => {
        if (e.target.classList.contains('modal')) {
            closePaymentModal();
        }
    };
}
