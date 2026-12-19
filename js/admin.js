// Admin login handler — WITH PROPER STATE TRACKING
document.getElementById('admin-login-form').addEventListener('submit', (e) => {
    e.preventDefault();
    
    const email = document.getElementById('admin-email').value;
    const password = document.getElementById('admin-password').value;
    const errorElement = document.getElementById('admin-error-message');
    
    errorElement.textContent = 'Logging in...';
    
    auth.signInWithEmailAndPassword(email, password)
        .then((userCredential) => {
            _adminAuthHandled = true;
            
            const userId = userCredential.user.uid;
            return database.ref('users/' + userId).once('value');
        })
        .then((snapshot) => {
            const userData = snapshot.val();
            
            if (!userData) {
                throw new Error("User data not found in database");
            }
            if (userData.role !== 'admin') {
                throw new Error("You don't have Don privileges");
            }
            
            // 🔥 Cache via helper + remember role
            if (window.dsCache) {
                window.dsCache.setUser(auth.currentUser.uid, userData);
                window.dsCache.setRole('admin');
            } else {
                localStorage.setItem('cached_user_data_' + auth.currentUser.uid, JSON.stringify(userData));
            }
            
            errorElement.textContent = 'Login successful!';
            errorElement.className = 'success-message';
            
            setTimeout(() => {
                showAdminLanding();
                initAdminDashboard();
                // 🆕 Step 4: ask to connect Biz Manager after login
                if (typeof promptBizManagerConnect === 'function') {
                    setTimeout(promptBizManagerConnect, 1500);
                }
            }, 500);
        })
        .catch((error) => {
            errorElement.textContent = error.message;
            errorElement.className = 'error-message';
            
            if (email === "desupremelaundry@gmail.com" && password === "Desupreme") {
                errorElement.textContent += " (Don account needs setup)";
                createAdminAccount();
            }
            
            auth.signOut();
        });
});

function createAdminAccount() {
    const adminEmail = "desupremelaundry@gmail.com";
    const adminPassword = "Desupreme";
    
    auth.createUserWithEmailAndPassword(adminEmail, adminPassword)
        .then((userCredential) => {
            const userId = userCredential.user.uid;
            return database.ref('users/' + userId).set({
                name: "Admin",
                email: adminEmail,
                role: "admin",
                createdAt: firebase.database.ServerValue.TIMESTAMP
            });
        })
        .then(() => {
            document.getElementById('admin-error-message').textContent = "Don account created! Please login again.";
            document.getElementById('admin-error-message').className = 'success-message';
        })
        .catch((error) => {
            if (error.code === 'auth/email-already-in-use') {
                document.getElementById('admin-error-message').textContent = "Don account exists but has incorrect permissions";
            } else {
                document.getElementById('admin-error-message').textContent = "Error creating Don account: " + error.message;
            }
        });
}

// Logout — clear cache so offline auto-login stops working
document.getElementById('admin-logout-btn').addEventListener('click', () => {
    if (_customersListener) {
        _customersListener.off();
        _customersListener = null;
    }
    
    // 🔥 Grab uid before signOut so we can clear that user's cache
    const uid = auth.currentUser ? auth.currentUser.uid : null;
    
    auth.signOut().then(() => {
        if (window.dsCache) {
            window.dsCache.clearUser(uid);
            window.dsCache.clearRole();
        }
        showSelection();
    });
});

let allCustomers = [];
let allCustomerProfiles = [];
let currentHistoryCustomerId = null;

// 🔥 Prevents renderCustomers from wiping the table during async loads
let _loadingInProgress = false;

// =============================================
// 🔥 DEDUPE TRACKING — prevents double entries after sync
// =============================================
const _recentlySyncedIds = new Set();
const _pendingOfflineSignatures = new Set();

function _makeSignature(data) {
    if (!data) return '';
    return [
        (data.name || '').trim().toLowerCase(),
        (data.email || '').trim().toLowerCase(),
        (data.items || '').trim().toLowerCase(),
        (data.date || '').trim()
    ].join('|');
}

// =============================================
// OFFLINE QUEUE
// =============================================
const OFFLINE_QUEUE_KEY = 'ds_offline_queue';

function getOfflineQueue() {
    try {
        return JSON.parse(localStorage.getItem(OFFLINE_QUEUE_KEY) || '[]');
    } catch (e) {
        return [];
    }
}

function saveOfflineQueue(queue) {
    localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(queue));
}

function addToOfflineQueue(entry) {
    const queue = getOfflineQueue();
    queue.push(entry);
    saveOfflineQueue(queue);
    console.log('📴 Added to offline queue:', entry);
}

function removeFromOfflineQueue(localId) {
    const queue = getOfflineQueue();
    const filtered = queue.filter(e => e.localId !== localId);
    saveOfflineQueue(filtered);
}

function isEntryOffline(entry) {
    return entry && (entry._offline === true || entry._pendingSync === true);
}

// =============================================
// OFFLINE TOAST
// =============================================
function showOfflineToast(message, type = 'info') {
    const existing = document.getElementById('offline-toast');
    if (existing) existing.remove();
    
    const colors = {
        success: '#2ecc71',
        error: '#e74c3c',
        info: '#3498db',
        warning: '#f39c12'
    };
    
    const toast = document.createElement('div');
    toast.id = 'offline-toast';
    toast.style.cssText = `
        position: fixed;
        bottom: 30px;
        left: 50%;
        transform: translateX(-50%);
        background: ${colors[type] || colors.info};
        color: white;
        padding: 14px 24px;
        border-radius: 8px;
        font-size: 14px;
        font-weight: 600;
        z-index: 99999;
        box-shadow: 0 4px 20px rgba(0,0,0,0.3);
        animation: slideUp 0.3s ease-out;
        max-width: 90%;
        text-align: center;
    `;
    toast.textContent = message;
    document.body.appendChild(toast);
    
    if (!document.getElementById('toast-animations')) {
        const style = document.createElement('style');
        style.id = 'toast-animations';
        style.textContent = `
            @keyframes slideUp {
                from { transform: translate(-50%, 100px); opacity: 0; }
                to { transform: translate(-50%, 0); opacity: 1; }
            }
        `;
        document.head.appendChild(style);
    }
    
    setTimeout(() => {
        if (toast.parentNode) {
            toast.style.opacity = '0';
            toast.style.transition = 'opacity 0.3s ease';
            setTimeout(() => toast.remove(), 300);
        }
    }, 3500);
}

// =============================================
// 🔥 SYNC OFFLINE QUEUE
// =============================================
async function syncOfflineQueue() {
    const queue = getOfflineQueue();
    if (queue.length === 0) return;
    
    console.log(`🔄 Syncing ${queue.length} offline entries...`);
    showOfflineToast(`🔄 Syncing ${queue.length} offline entries...`, 'info');
    
    let synced = 0;
    let failed = 0;
    
    for (const entry of queue) {
        try {
            if (entry.type === 'new_order') {
                const sig = _makeSignature(entry.data);
                if (sig) _pendingOfflineSignatures.add(sig);
                _recentlySyncedIds.add(entry.localId);
                
                console.log(`✅ new_order flushed by Firebase: ${entry.localId}`);
                removeFromOfflineQueue(entry.localId);
                
                setTimeout(() => {
                    _pendingOfflineSignatures.delete(sig);
                    _recentlySyncedIds.delete(entry.localId);
                }, 8000);
                
                synced++;
                
            } else if (entry.type === 'edit_order') {
                const data = { ...entry.data };
                delete data._offline;
                delete data._pendingSync;
                delete data._localId;
                await database.ref('customers/' + entry.targetId).update(data);
                console.log(`✅ Synced edit_order: ${entry.targetId}`);
                removeFromOfflineQueue(entry.localId);
                
                const idx = allCustomers.findIndex(c => c.id === entry.targetId);
                if (idx !== -1) {
                    delete allCustomers[idx]._offline;
                    delete allCustomers[idx]._pendingSync;
                }
                sortAndRenderCustomers();
                synced++;
                
            } else if (entry.type === 'delete_order') {
                allCustomers = allCustomers.filter(c => c.id !== entry.targetId);
                sortAndRenderCustomers();
                
                await database.ref('customers/' + entry.targetId).remove();
                console.log(`✅ Synced delete_order: ${entry.targetId}`);
                removeFromOfflineQueue(entry.localId);
                synced++;
                
            } else if (entry.type === 'points') {
                const data = { ...entry.data };
                delete data._offline;
                await database.ref('pointsHistory/' + entry.data.timestamp).set(data);
                console.log(`✅ Synced points`);
                removeFromOfflineQueue(entry.localId);
                synced++;
                
            } else if (entry.type === 'redemption') {
                const data = { ...entry.data };
                delete data._offline;
                await database.ref('redemptions/' + entry.data.timestamp).set(data);
                console.log(`✅ Synced redemption`);
                removeFromOfflineQueue(entry.localId);
                synced++;
                
            } else if (entry.type === 'payment') {
                await database.ref('customers/' + entry.targetId).update(entry.data);
                console.log(`✅ Synced payment`);
                removeFromOfflineQueue(entry.localId);
                synced++;
            }
            
        } catch (err) {
            failed++;
            console.error(`❌ Failed to sync ${entry.type}:`, err);
            if (entry.type === 'new_order') {
                _recentlySyncedIds.delete(entry.localId);
                const sig = _makeSignature(entry.data);
                if (sig) _pendingOfflineSignatures.delete(sig);
            }
        }
    }
    
    if (synced > 0) {
        showOfflineToast(`✅ Synced ${synced} entries${failed > 0 ? ` — ${failed} failed` : ''}`, failed > 0 ? 'warning' : 'success');
    }
    
    if (typeof loadCustomerProfiles === 'function') {
        setTimeout(() => loadCustomerProfiles(), 500);
    }
    
    console.log('✅ Sync complete');
}

window.addEventListener('online', () => {
    console.log('🌐 Back online — syncing offline queue');
    setTimeout(() => syncOfflineQueue(), 1500);
});

window.cleanupOrphanedOfflineEntries = function() {
    console.log('🧹 Running cleanup...');
    const queueBefore = getOfflineQueue();
    saveOfflineQueue([]);
    allCustomers = allCustomers.filter(c => !c._offline && !c._pendingSync);
    if (typeof loadCustomers === 'function') loadCustomers();
    if (typeof loadCustomerProfiles === 'function') loadCustomerProfiles();
    showOfflineToast(`🧹 Cleaned up ${queueBefore.length} orphaned entries`, 'success');
};

// =============================================
// 🔥 REAL-TIME CUSTOMERS LISTENER
// =============================================
let _customersListener = null;
let _usersMap = new Map();

function _persistCustomersCache() {
    if (window.dsCache) {
        window.dsCache.setCustomers(allCustomers);
    }
}

function setupCustomersListener() {
    if (_customersListener) {
        _customersListener.off();
        _customersListener = null;
    }
    
    database.ref('users').once('value').then(usersSnap => {
        _usersMap = new Map();
        if (usersSnap.exists()) {
            usersSnap.forEach(userSnap => {
                const user = userSnap.val();
                if (user.email && user.role === 'customer') {
                    _usersMap.set(user.email, user);
                }
            });
        }
        
        console.log(`👥 Users map built with ${_usersMap.size} customers`);
        
        _customersListener = database.ref('customers');
        
        _customersListener.on('child_added', (snap) => {
            const customer = snap.val();
            customer.id = snap.key;
            customer.points = customer.points || 0;
            
            if (customer.email && _usersMap.has(customer.email)) {
                const userData = _usersMap.get(customer.email);
                customer.phoneFromUser = userData.phone || 'Not provided';
            } else {
                customer.phoneFromUser = 'Not provided';
            }
            
            if (!navigator.onLine) {
                customer._offline = true;
                customer._pendingSync = true;
            }
            
            if (navigator.onLine) {
                const sig = _makeSignature(customer);
                if (_pendingOfflineSignatures.has(sig)) {
                    console.log(`🧹 Deduping just-synced entry: ${customer.name}`);
                    const dupIdx = allCustomers.findIndex(c => 
                        c._offline && _makeSignature(c) === sig
                    );
                    if (dupIdx !== -1) {
                        allCustomers[dupIdx] = customer;
                        _pendingOfflineSignatures.delete(sig);
                        sortAndRenderCustomers();
                        return;
                    }
                    _pendingOfflineSignatures.delete(sig);
                }
            }
            
            const existingIdx = allCustomers.findIndex(c => c.id === snap.key);
            if (existingIdx === -1) {
                allCustomers.push(customer);
                console.log(`➕ Firebase child_added: ${customer.name || customer.email}`);
                sortAndRenderCustomers();
            }
        });
        
        _customersListener.on('child_changed', (snap) => {
            const customer = snap.val();
            customer.id = snap.key;
            customer.points = customer.points || 0;
            
            if (customer.email && _usersMap.has(customer.email)) {
                const userData = _usersMap.get(customer.email);
                customer.phoneFromUser = userData.phone || 'Not provided';
            } else {
                customer.phoneFromUser = 'Not provided';
            }
            
            const idx = allCustomers.findIndex(c => c.id === snap.key);
            if (idx !== -1) {
                const wasOffline = allCustomers[idx]._offline;
                const stillOffline = !navigator.onLine;
                
                allCustomers[idx] = {
                    ...customer,
                    ...(stillOffline && wasOffline ? { _offline: true, _pendingSync: true } : {})
                };
                console.log(`🔄 Firebase child_changed: ${customer.name || customer.email}`);
                sortAndRenderCustomers();
            }
        });
        
        _customersListener.on('child_removed', (snap) => {
            allCustomers = allCustomers.filter(c => c.id !== snap.key);
            console.log(`➖ Firebase child_removed: ${snap.key}`);
            sortAndRenderCustomers();
        });
        
        console.log('✅ Real-time customers listener active');
    });
}

function sortAndRenderCustomers() {
    allCustomers.sort((a, b) => {
        const dateA = a.date ? new Date(a.date) : new Date(0);
        const dateB = b.date ? new Date(b.date) : new Date(0);
        return dateB - dateA;
    });
    renderCustomers(allCustomers);
    // 🔥 Persist cache on every render
    _persistCustomersCache();
}

// =============================================
// 🔥 INIT ADMIN DASHBOARD — offline fast-path
// =============================================
function initAdminDashboard() {
    setupEventListeners();
    document.getElementById('customer-date-input').valueAsDate = new Date();

    // 🆕 Step 4: prompt to connect Biz Manager if not already connected
    if (typeof promptBizManagerConnect === 'function') {
        setTimeout(promptBizManagerConnect, 1500);
    }

    // 🔥 OFFLINE FAST PATH — paint from cache, skip Firebase entirely
    if (!navigator.onLine) {
        console.log('📴 Admin dashboard offline — rendering from cache');

        const cachedCustomers = window.dsCache ? window.dsCache.getCustomers() : [];
        const cachedProfiles = window.dsCache ? window.dsCache.getProfiles() : [];

        if (cachedCustomers.length > 0) {
            allCustomers = cachedCustomers.map(c => ({
                ...c,
                _offline: true,
                _pendingSync: true
            }));
            sortAndRenderCustomers();
        } else {
            // Merge whatever is in the offline queue
            const offlineQueue = getOfflineQueue();
            allCustomers = [];
            offlineQueue.forEach(entry => {
                if (entry.type === 'new_order') {
                    allCustomers.push({
                        ...entry.data,
                        id: entry.localId,
                        _offline: true,
                        _pendingSync: true
                    });
                }
            });
            sortAndRenderCustomers();
        }

        if (cachedProfiles.length > 0) {
            allCustomerProfiles = cachedProfiles;
            renderCustomerProfiles(allCustomerProfiles);
        } else {
            renderCustomerProfiles([]);
        }

        const queue = getOfflineQueue();
        if (queue.length > 0) {
            showOfflineToast(`📴 ${queue.length} offline entries waiting to sync`, 'info');
        }
        return;
    }

    // 🔥 ONLINE PATH — normal flow
    loadCustomers();
    setupCustomersListener();
    loadCustomerProfiles();

    const queue = getOfflineQueue();
    if (queue.length > 0) {
        showOfflineToast(`📴 ${queue.length} offline entries waiting to sync`, 'info');
        setTimeout(() => syncOfflineQueue(), 2000);
    }
}

// =============================================
// LOAD CUSTOMERS
// =============================================
function loadCustomers() {
    showLoading();
    _loadingInProgress = true;  // 🔥 guard
    
    Promise.all([
        database.ref('customers').once('value'),
        database.ref('users').once('value')
    ]).then(([customersSnapshot, usersSnapshot]) => {
        allCustomers = [];
        
        const usersMap = new Map();
        if (usersSnapshot.exists()) {
            usersSnapshot.forEach(userSnapshot => {
                const user = userSnapshot.val();
                if (user.email && user.role === 'customer') {
                    usersMap.set(user.email, user);
                }
            });
        }
        
        if (customersSnapshot.exists()) {
            customersSnapshot.forEach(child => {
                const customer = child.val();
                customer.id = child.key;
                customer.points = customer.points || 0;
                
                if (customer.email && usersMap.has(customer.email)) {
                    const userData = usersMap.get(customer.email);
                    customer.phoneFromUser = userData.phone || 'Not provided';
                } else {
                    customer.phoneFromUser = 'Not provided';
                }
                
                allCustomers.push(customer);
            });
        }
        
        const offlineQueue = getOfflineQueue();
        offlineQueue.forEach(entry => {
            if (entry.type === 'new_order') {
                const sig = _makeSignature(entry.data);
                
                const alreadyPresent = allCustomers.some(c => 
                    _makeSignature(c) === sig
                );
                
                if (alreadyPresent) {
                    console.log('🧹 Skipping queued entry (already in Firebase cache):', entry.data.name);
                    removeFromOfflineQueue(entry.localId);
                    return;
                }
                
                allCustomers.push({
                    ...entry.data,
                    id: entry.localId,
                    _offline: true,
                    _pendingSync: true
                });
            }
        });
        
        if (!navigator.onLine) {
            allCustomers.forEach(c => {
                if (!c._offline) {
                    c._offline = true;
                    c._pendingSync = true;
                }
            });
        }
        
        allCustomers.sort((a, b) => {
            const dateA = a.date ? new Date(a.date) : new Date(0);
            const dateB = b.date ? new Date(b.date) : new Date(0);
            return dateB - dateA;
        });
        
        renderCustomers(allCustomers);
        _persistCustomersCache();  // 🔥 cache for offline
        _loadingInProgress = false;
        hideLoading();
    }).catch(error => {
        _loadingInProgress = false;
        hideLoading();
        
        if (!navigator.onLine) {
            // 🔥 Fall back to cache
            const cached = window.dsCache ? window.dsCache.getCustomers() : [];
            allCustomers = cached.map(c => ({ ...c, _offline: true, _pendingSync: true }));

            if (allCustomers.length === 0) {
                // Try offline queue as last resort
                const offlineQueue = getOfflineQueue();
                offlineQueue.forEach(entry => {
                    if (entry.type === 'new_order') {
                        allCustomers.push({
                            ...entry.data,
                            id: entry.localId,
                            _offline: true,
                            _pendingSync: true
                        });
                    }
                });
            }

            if (allCustomers.length === 0) {
                document.getElementById('customers-list').innerHTML = '<tr><td colspan="9" style="text-align: center; padding: 2rem;">No orders available (offline)</td></tr>';
            } else {
                renderCustomers(allCustomers);
            }
        } else {
            alert('Error loading laundry orders');
        }
    });
}

// =============================================
// PAYMENT CHECKBOX (OFFLINE-AWARE)
// =============================================
function setupAdminPaymentCheckbox(orderId, checkbox) {
    checkbox.addEventListener('change', function() {
        const isChecked = this.checked;
        const paymentData = {
            paymentConfirmed: isChecked,
            paymentConfirmedAt: isChecked ? firebase.database.ServerValue.TIMESTAMP : null,
            updatedBy: 'admin'
        };
        
        showLoading();
        
        if (!navigator.onLine) {
            try {
                database.ref('customers/' + orderId).update(paymentData);
            } catch (e) { /* still queued */ }
            
            const idx = allCustomers.findIndex(c => c.id === orderId);
            if (idx !== -1) {
                allCustomers[idx].paymentConfirmed = isChecked;
            }
            
            addToOfflineQueue({
                localId: 'pay_' + Date.now(),
                type: 'payment',
                targetId: orderId,
                data: { paymentConfirmed: isChecked, updatedBy: 'admin' },
                timestamp: Date.now()
            });
            
            hideLoading();
            showOfflineToast('📴 Payment queued — will sync when online', 'warning');
            renderCustomers(allCustomers);
            _persistCustomersCache();  // 🔥
            return;
        }
        
        database.ref('customers/' + orderId).update(paymentData)
            .then(() => {
                hideLoading();
            })
            .catch(error => {
                hideLoading();
                alert('Error updating payment status: ' + error.message);
                this.checked = !isChecked;
            });
    });
}

function getPaymentStatus(customer) {
    if (customer.paymentConfirmed) {
        return {
            text: 'Confirmed',
            class: 'payment-confirmed',
            customerChecked: true,
            adminChecked: true,
            customerDisabled: true
        };
    } else if (customer.paymentSent) {
        return {
            text: 'Sent - Pending',
            class: 'payment-sent',
            customerChecked: true,
            adminChecked: false,
            customerDisabled: false
        };
    } else {
        return {
            text: 'Pending',
            class: 'payment-pending',
            customerChecked: false,
            adminChecked: false,
            customerDisabled: false
        };
    }
}

// =============================================
// RENDER CUSTOMERS
// =============================================
function renderCustomers(customers) {
    const customersList = document.getElementById('customers-list');
    if (!customersList) return;

    // 🔥 Don't wipe table during an active load
    if (customers.length === 0 && _loadingInProgress) {
        return;
    }

    customersList.innerHTML = '';
    
    if (customers.length === 0) {
        customersList.innerHTML = '<tr><td colspan="9" style="text-align: center; padding: 2rem;">No laundry orders found</td></tr>';
        return;
    }
    
    customers.forEach(customer => {
        const row = document.createElement('tr');
        const paymentStatus = getPaymentStatus(customer);
        const isOffline = isEntryOffline(customer);
        
        if (isOffline) {
            row.style.background = 'rgba(243, 156, 18, 0.15)';
            row.style.borderLeft = '4px solid #f39c12';
        }
        
        const offlineBadge = isOffline 
            ? ' <span style="background:#f39c12; color:white; padding:2px 8px; border-radius:10px; font-size:10px; font-weight:700; white-space:nowrap;">📴 Offline</span>' 
            : '';
        
        row.innerHTML = `
            <td><span class="order-customer-name" data-order-id="${customer.id}">${customer.name || ''}</span>${offlineBadge}</td>
            <td>${customer.phone || customer.phoneFromUser || 'Not provided'}</td>
            <td>${customer.email || ''}</td>
            <td>${customer.items || ''}</td>
            <td>${customer.date || ''}</td>
            <td class="status-${getStatusClass(customer)}">${formatStatus(customer)}</td>
            <td><span class="points-badge">${customer.points || 0}</span></td>
            <td class="payment-cell">
                <div class="payment-controls">
                    <label class="payment-checkbox-label">
                        <input type="checkbox" class="payment-checkbox admin-payment-checkbox" 
                               ${paymentStatus.adminChecked ? 'checked' : ''}
                               data-order="${customer.id}">
                        <span class="payment-status ${paymentStatus.class}">
                            ${paymentStatus.text}
                        </span>
                    </label>
                </div>
            </td>
            <td>
                <div class="action-buttons">
                    <button class="btn btn-primary edit-btn" data-id="${customer.id}" ${isOffline ? 'disabled title="Wait for sync to edit"' : ''}>Edit</button>
                    <button class="btn btn-danger delete-btn" data-id="${customer.id}">Whack</button>
                    <button class="btn btn-warning quick-add-btn" data-id="${customer.id}">Quick Add</button>
                </div>
            </td>
        `;
        
        customersList.appendChild(row);
        
        const adminCheckbox = row.querySelector('.admin-payment-checkbox');
        if (adminCheckbox) {
            setupAdminPaymentCheckbox(customer.id, adminCheckbox);
        }
        
        row.querySelector('.edit-btn').addEventListener('click', () => editCustomer(customer.id));
        row.querySelector('.delete-btn').addEventListener('click', () => deleteCustomer(customer.id));
        row.querySelector('.quick-add-btn').addEventListener('click', () => quickAddCustomer(customer.id));
    });

    // 🆕 Bind click / long-press on customer names for clothes price prompt
    attachOrderNameHandlers();
}

// =============================================
// 🆕 CLOTHES PRICE PROMPT — ON ORDER LIST NAME
// =============================================
let _pressTimer = null;
let _longPressed = false;

function attachOrderNameHandlers() {
    document.querySelectorAll('.order-customer-name').forEach(el => {
        if (el.dataset.bound === '1') return;
        el.dataset.bound = '1';

        const orderId = el.getAttribute('data-order-id');
        el.style.cursor = 'pointer';
        el.style.textDecoration = 'underline dotted';

        // Long press (mobile)
        el.addEventListener('touchstart', () => {
            _longPressed = false;
            _pressTimer = setTimeout(() => {
                _longPressed = true;
                openOrderClothesPrompt(orderId);
            }, 600);
        }, { passive: true });

        el.addEventListener('touchend', () => clearTimeout(_pressTimer));
        el.addEventListener('touchmove', () => clearTimeout(_pressTimer));

        // Click (desktop + tap)
        el.addEventListener('click', (e) => {
            if (_longPressed) {
                _longPressed = false;
                return;
            }
            e.stopPropagation();
            openOrderClothesPrompt(orderId);
        });
    });
}

function openOrderClothesPrompt(orderId) {
    // Prefer the in-memory customer object; fall back to Firebase
    let customer = allCustomers.find(c => c.id === orderId);

    const proceed = (customerData) => {
        if (!customerData) {
            alert('Order not found');
            return;
        }
        const existing = customerData.clothesPrice;

        const modal = document.createElement('div');
        modal.className = 'modal';
        modal.style.display = 'flex';
        modal.id = 'clothes-price-modal';

        modal.innerHTML = `
            <div class="modal-content" style="max-width:450px;">
                <div class="modal-header">
                    <h3 class="modal-title">${existing ? 'Clothes Details' : 'Add Clothes Price'}</h3>
                    <button class="close-modal" id="cp-close">&times;</button>
                </div>
                <div class="modal-body">
                    <p style="margin-bottom:1rem;color:#ccc;">
                        Customer: <strong style="color:#d4af37;">${customerData.name || customerData.email || ''}</strong>
                    </p>
                    ${existing
                        ? `<div class="summary-card"><div class="summary-item">
                             <div class="summary-value">₦${Number(existing).toLocaleString()}</div>
                             <div class="summary-label">Clothes Price</div>
                           </div></div>
                           <p style="color:#888;font-size:0.9rem;">Price already saved. You can send the details to WhatsApp.</p>`
                        : `<div class="form-group">
                             <label class="form-label" for="cp-price-input">Clothes Price (₦)</label>
                             <input type="number" id="cp-price-input" class="form-control"
                                    placeholder="e.g. 2500" min="0" step="50">
                           </div>`}
                </div>
                <div class="modal-footer" style="display:flex;gap:0.5rem;justify-content:flex-end;">
                    ${existing
                        ? `<button class="btn btn-success" id="cp-whatsapp">Send to WhatsApp</button>`
                        : `<button class="btn btn-primary" id="cp-save">Save Price</button>`}
                    <button class="btn btn-danger" id="cp-cancel">Cancel</button>
                </div>
            </div>
        `;
        document.body.appendChild(modal);

        const close = () => modal.remove();
        modal.querySelector('#cp-close').onclick = close;
        modal.querySelector('#cp-cancel').onclick = close;

        const saveBtn = modal.querySelector('#cp-save');
        if (saveBtn) {
            saveBtn.onclick = () => {
                const val = modal.querySelector('#cp-price-input').value;
                if (!val || Number(val) <= 0) {
                    alert('Please enter a valid price.');
                    return;
                }
                const price = Number(val);

                if (!navigator.onLine) {
                    try {
                        database.ref('customers/' + orderId + '/clothesPrice').set(price);
                    } catch (e) { /* queued */ }

                    if (customer) customer.clothesPrice = price;
                    addToOfflineQueue({
                        localId: 'price_' + Date.now(),
                        type: 'payment',
                        targetId: orderId,
                        data: { clothesPrice: price },
                        timestamp: Date.now()
                    });
                    close();
                    showOfflineToast('📴 Price saved offline — will sync', 'warning');
                    sortAndRenderCustomers();
                    return;
                }

                database.ref('customers/' + orderId + '/clothesPrice').set(price)
                    .then(() => {
                        if (customer) customer.clothesPrice = price;
                        close();
                        showOfflineToast('✅ Price saved', 'success');
                        sortAndRenderCustomers();
                    })
                    .catch(err => {
                        console.error('Save price failed:', err);
                        alert('Failed to save price: ' + err.message);
                    });
            };
        }

        const waBtn = modal.querySelector('#cp-whatsapp');
        if (waBtn) {
            waBtn.onclick = () => sendOrderClothesToWhatsApp(customerData, existing);
        }
    };

    if (customer) {
        proceed(customer);
    } else {
        database.ref('customers/' + orderId).once('value')
            .then(snap => {
                const data = snap.val();
                if (data) data.id = orderId;
                proceed(data);
            })
            .catch(() => alert('Could not load order'));
    }
}

function sendOrderClothesToWhatsApp(customer, price) {
    // Priority: order's own phone → phone from users node
    let phone = (customer.phone || customer.phoneFromUser || '').toString().trim();

    // Normalize: strip spaces, dashes, leading +
    phone = phone.replace(/[\s\-()]/g, '').replace(/^\+/, '');

    // Nigerian local format (e.g. 0904...) → 234904...
    if (phone.startsWith('0')) {
        phone = '234' + phone.slice(1);
    }

    if (!phone || !/^\d{10,15}$/.test(phone)) {
        alert('No valid customer phone number on this order. Add a phone number first.');
        return;
    }

    const hour = new Date().getHours();
    const greeting = hour < 12 ? 'Good morning'
                    : hour < 17 ? 'Good afternoon'
                    : 'Good evening';

    // ---- Split items into one-per-line, ignoring numbers inside () or [] ----
    const rawItems = (customer.items || '').trim();

    let itemsBlock = '(no items listed)';
    if (rawItems) {
        // 1. Protect contents inside () and [] so their numbers don't trigger splits
        const protectedParts = [];
        const protectedStr = rawItems
            .replace(/\s+/g, ' ')
            .replace(/(\([^)]*\)|\[[^\]]*\])/g, (m) => {
                protectedParts.push(m);
                return `\u0000${protectedParts.length - 1}\u0000`;
            });

        // 2. Insert a newline before every number that starts a new item
        let split = protectedStr
            .replace(/(^|\s)(\d+)\s+/g, '\n$2 ')
            .trim();

        // 3. Restore protected parts
        split = split.replace(/\u0000(\d+)\u0000/g, (_, i) => protectedParts[Number(i)]);

        itemsBlock = split;
    }

    const message =
        `${greeting}, your clothes:\n` +
        `${itemsBlock}\n` +
        `Total: ₦${Number(price).toLocaleString()}`;

    window.open(`https://wa.me/${phone}?text=${encodeURIComponent(message)}`, '_blank');
}

// =============================================
// LOAD CUSTOMER PROFILES — Step 2 version
// Reads from customerProfiles/ node instead of users/
// =============================================
async function loadCustomerProfiles() {
    showLoading();

    // 🔥 Offline fast path — use cached profiles
    if (!navigator.onLine) {
        const cached = window.dsCache ? window.dsCache.getProfiles() : [];
        allCustomerProfiles = cached;
        renderCustomerProfiles(allCustomerProfiles);
        hideLoading();
        return;
    }

    try {
        // Load everything in parallel
        const [profiles, ordersSnap, pointsSnap, redemptionsSnap] = await Promise.all([
            loadAllCustomerProfiles(),
            database.ref('customers').once('value'),
            database.ref('pointsHistory').once('value'),
            database.ref('redemptions').once('value')
        ]);

        const orders = [];
        ordersSnap.forEach(child => {
            const o = child.val();
            o.id = child.key;
            orders.push(o);
        });

        const points = [];
        pointsSnap.forEach(child => {
            points.push(child.val());
        });

        const redemptions = [];
        redemptionsSnap.forEach(child => {
            redemptions.push(child.val());
        });

        // Compute stats for each profile
        const enriched = [];
        for (const profile of profiles) {
            const stats = await computeProfileStats(profile, orders, points, redemptions);
            enriched.push({
                ...profile,
                id: profile.id,
                // Legacy fields for compatibility
                totalOrders: stats.totalOrders,
                totalPointsFromClothes: stats.totalPointsFromOrders,
                currentBalance: stats.balance,
                _stats: stats
            });
        }

        // Sort by name
        enriched.sort((a, b) => (a.name || '').localeCompare(b.name || ''));

        allCustomerProfiles = enriched;

        // Cache for offline
        if (window.dsCache) window.dsCache.setProfiles(enriched);

        renderCustomerProfiles(allCustomerProfiles);
    } catch (err) {
        console.error('Error loading profiles:', err);
        // Fallback to cache
        const cached = window.dsCache ? window.dsCache.getProfiles() : [];
        if (cached.length > 0) {
            allCustomerProfiles = cached;
            renderCustomerProfiles(allCustomerProfiles);
        } else {
            document.getElementById('customer-history-list').innerHTML = '<p>Error loading profiles.</p>';
        }
    } finally {
        hideLoading();
    }
}

// =============================================
// RENDER CUSTOMER PROFILES — Step 2 version
// =============================================
function renderCustomerProfiles(customers) {
    const customerHistoryList = document.getElementById('customer-history-list');
    customerHistoryList.innerHTML = '';

    if (!customers || customers.length === 0) {
        customerHistoryList.innerHTML = `
            <div style="text-align:center; padding:40px; color:#888;">
                <div style="font-size:48px; margin-bottom:12px;">📇</div>
                <p>No customer profiles yet.</p>
                <p style="font-size:13px;">Click "🔧 Build Profiles" at the bottom right to scan your orders.</p>
            </div>
        `;
        return;
    }

    customers.forEach(customer => {
        const card = document.createElement('div');
        card.className = 'customer-history-card';

        const stats = customer._stats || {};
        const orderCount = customer.totalOrders || 0;
        const balance = customer.currentBalance || 0;
        const earned = stats.totalEarned || 0;
        const redeemed = stats.totalRedeemed || 0;

        const balanceColor = balance > 0 ? '#2ecc71' : balance < 0 ? '#e74c3c' : '#888';
        const initials = (customer.name || '?')
            .split(' ')
            .filter(Boolean)
            .slice(0, 2)
            .map(s => s[0].toUpperCase())
            .join('');

        card.innerHTML = `
            <div class="customer-history-header" style="display:flex; align-items:center; gap:12px;">
                <div style="
                    width:48px; height:48px; border-radius:50%;
                    background: linear-gradient(135deg, #8B0000, #5c0000);
                    color: white; display:flex; align-items:center; justify-content:center;
                    font-weight:700; font-size:18px; flex-shrink:0;
                ">${initials || '?'}</div>
                <div style="flex:1; min-width:0;">
                    <h3 style="margin:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
                        ${customer.name || '(unnamed)'}
                    </h3>
                    <div style="font-size:12px; color:#aaa; margin-top:2px;">
                        ${customer.email ? `📧 ${customer.email}` : ''}
                        ${customer.email && customer.phone ? ' · ' : ''}
                        ${customer.phone ? `📞 ${customer.phone}` : ''}
                        ${!customer.email && !customer.phone ? '<em>no contact info</em>' : ''}
                    </div>
                </div>
                <div style="
                    background:${balanceColor}22;
                    color:${balanceColor};
                    padding:6px 12px;
                    border-radius:20px;
                    font-weight:700;
                    font-size:14px;
                    white-space:nowrap;
                ">⭐ ${balance}</div>
            </div>

            <div class="customer-history-content" style="margin-top:12px;">
                <div class="customer-history-details" style="
                    display:grid;
                    grid-template-columns:repeat(4, 1fr);
                    gap:8px;
                    font-size:13px;
                ">
                    <div style="background:#1a1a1a; padding:8px 10px; border-radius:6px;">
                        <div style="font-size:10px; color:#888;">📦 Orders</div>
                        <div style="font-weight:700; color:#d4af37; font-size:15px;">${orderCount}</div>
                    </div>
                    <div style="background:#1a1a1a; padding:8px 10px; border-radius:6px;">
                        <div style="font-size:10px; color:#888;">⭐ Earned</div>
                        <div style="font-weight:700; color:#2ecc71; font-size:15px;">${earned}</div>
                    </div>
                    <div style="background:#1a1a1a; padding:8px 10px; border-radius:6px;">
                        <div style="font-size:10px; color:#888;">🎁 Redeemed</div>
                        <div style="font-weight:700; color:#e74c3c; font-size:15px;">${redeemed}</div>
                    </div>
                    <div style="background:#1a1a1a; padding:8px 10px; border-radius:6px;">
                        <div style="font-size:10px; color:#888;">💰 Balance</div>
                        <div style="font-weight:700; color:${balanceColor}; font-size:15px;">${balance}</div>
                    </div>
                </div>

                <div class="action-buttons" style="margin-top:12px; display:flex; gap:6px; flex-wrap:wrap;">
                    <button class="btn btn-primary open-profile-btn" data-id="${customer.id}" style="flex:1;">
                        👁️ Open Profile
                    </button>
                    <button class="btn add-points-btn" data-id="${customer.id}" data-email="${customer.email || ''}" style="flex:1;">
                        ⭐ Grant
                    </button>
                    <button class="btn redeem-btn" data-id="${customer.id}" data-email="${customer.email || ''}" style="flex:1;">
                        🎁 Spend
                    </button>
                </div>
            </div>
        `;

        customerHistoryList.appendChild(card);

       // Open Profile — Step 3: full-screen profile view
card.querySelector('.open-profile-btn').addEventListener('click', (e) => {
    const id = e.currentTarget.getAttribute('data-id');
    const email = customer.email || '';
    if (typeof openCustomerProfile === 'function') {
        openCustomerProfile(id, email);
    } else if (typeof openHistoryModal === 'function') {
        // Fallback to old modal if new file didn't load
        openHistoryModal(id, email);
    } else {
        alert('Profile view not available');
    }
});

        // Grant respect
        card.querySelector('.add-points-btn').addEventListener('click', (e) => {
            const id = e.currentTarget.getAttribute('data-id');
            const email = e.currentTarget.getAttribute('data-email');
            openAddPointsModal(id, email);
        });

        // Spend respect
        card.querySelector('.redeem-btn').addEventListener('click', (e) => {
            const id = e.currentTarget.getAttribute('data-id');
            const email = e.currentTarget.getAttribute('data-email');
            openRedeemModal(id, email);
        });
    });
}

function calculateCustomerActualBalance(customerEmail) {
    return new Promise((resolve) => {
        let totalEarned = 0;
        let totalRedeemed = 0;
        
        database.ref('customers').orderByChild('email').equalTo(customerEmail).once('value')
            .then(ordersSnapshot => {
                if (ordersSnapshot.exists()) {
                    ordersSnapshot.forEach(orderSnapshot => {
                        const order = orderSnapshot.val();
                        totalEarned += parseInt(order.points) || 0;
                    });
                }
                
                return database.ref('pointsHistory').once('value');
            })
            .then(pointsHistorySnapshot => {
                if (pointsHistorySnapshot.exists()) {
                    pointsHistorySnapshot.forEach(pointSnapshot => {
                        const point = pointSnapshot.val();
                        if (point.customerEmail === customerEmail || point.email === customerEmail) {
                            totalEarned += parseInt(point.pointsAdded) || 0;
                        }
                    });
                }
                
                return database.ref('redemptions').orderByChild('customerEmail').equalTo(customerEmail).once('value');
            })
            .then(redemptionsSnapshot => {
                if (redemptionsSnapshot.exists()) {
                    redemptionsSnapshot.forEach(redemptionSnapshot => {
                        const redemption = redemptionSnapshot.val();
                        totalRedeemed += parseInt(redemption.pointsUsed) || 0;
                    });
                }
                
                const finalBalance = totalEarned - totalRedeemed;
                resolve(finalBalance);
            })
            .catch(error => {
                resolve(0);
            });
    });
}

function formatStatus(customer) {
    if (customer.collected) return 'Completed';
    if (customer.ready) return 'Ready';
    return 'In Progress';
}

function getStatusClass(customer) {
    if (customer.collected) return 'collected';
    if (customer.ready) return 'ready';
    return 'pending';
}

function openAddCustomerModal() {
    document.getElementById('modal-title').textContent = 'Initiate New Member';
    document.getElementById('customer-form').reset();
    document.getElementById('customer-id').value = '';
    document.getElementById('customer-points-input').value = '0';
    document.getElementById('customer-date-input').valueAsDate = new Date();
    
    document.getElementById('phone-field-group').style.display = 'block';
    document.getElementById('customer-phone-input').required = true;
    
    document.getElementById('customer-modal').removeAttribute('data-quick-add');
    document.getElementById('customer-modal').style.display = 'flex';
}

function quickAddCustomer(customerId) {
    showLoading();
    const customer = allCustomers.find(c => c.id === customerId);
    
    if (!customer) {
        hideLoading();
        alert('Family member not found');
        return;
    }
    
    document.getElementById('modal-title').textContent = 'Quick Add (Duplicate)';
    document.getElementById('customer-form').reset();
    document.getElementById('customer-id').value = '';
    
    document.getElementById('customer-name-input').value = customer.name || '';
    document.getElementById('customer-email-input').value = customer.email || '';
    document.getElementById('customer-date-input').valueAsDate = new Date();
    document.getElementById('customer-points-input').value = '0';
    document.getElementById('customer-status-input').value = 'pending';
    
    document.getElementById('phone-field-group').style.display = 'none';
    document.getElementById('customer-phone-input').required = false;
    document.getElementById('customer-phone-input').value = '';
    
    document.getElementById('customer-modal').setAttribute('data-quick-add', 'true');
    document.getElementById('customer-modal').style.display = 'flex';
    
    setTimeout(() => {
        document.getElementById('customer-items-input').focus();
    }, 100);
    
    hideLoading();
}

function editCustomer(customerId) {
    showLoading();
    const customer = allCustomers.find(c => c.id === customerId);
    
    if (!customer) {
        hideLoading();
        alert('Family member not found');
        return;
    }
    
    if (isEntryOffline(customer)) {
        hideLoading();
        alert('This entry is still offline — wait for it to sync before editing');
        return;
    }
    
    document.getElementById('modal-title').textContent = 'Edit Family Member';
    document.getElementById('customer-id').value = customerId;
    document.getElementById('customer-name-input').value = customer.name || '';
    document.getElementById('customer-email-input').value = customer.email || '';
    document.getElementById('customer-items-input').value = customer.items || '';
    document.getElementById('customer-date-input').value = customer.date || '';
    document.getElementById('customer-points-input').value = customer.points || 0;
    
    document.getElementById('phone-field-group').style.display = 'block';
    document.getElementById('customer-phone-input').required = false;
    document.getElementById('customer-phone-input').value = '';
    
    if (customer.collected) {
        document.getElementById('customer-status-input').value = 'collected';
    } else if (customer.ready) {
        document.getElementById('customer-status-input').value = 'ready';
    } else {
        document.getElementById('customer-status-input').value = 'pending';
    }
    
    document.getElementById('customer-modal').removeAttribute('data-quick-add');
    document.getElementById('customer-modal').style.display = 'flex';
    hideLoading();
}

// =============================================
// HANDLE FORM SUBMIT
// =============================================
function handleFormSubmit(e) {
    e.preventDefault();
    
    const isQuickAdd = document.getElementById('customer-modal').getAttribute('data-quick-add') === 'true';
    
    const formData = {
        name: document.getElementById('customer-name-input').value.trim(),
        email: document.getElementById('customer-email-input').value.trim(),
        items: document.getElementById('customer-items-input').value.trim(),
        date: document.getElementById('customer-date-input').value,
        points: parseInt(document.getElementById('customer-points-input').value) || 0,
        ready: document.getElementById('customer-status-input').value === 'ready',
        collected: document.getElementById('customer-status-input').value === 'collected'
    };
    
    if (!isQuickAdd && document.getElementById('phone-field-group').style.display !== 'none') {
        const phone = document.getElementById('customer-phone-input').value.trim();
        if (phone) {
            formData.phone = phone;
        }
    }
    
    if (!formData.name || !formData.items || !formData.date) {
        alert('Please fill in all required fields');
        return;
    }
    
    showLoading();
    
    const customerId = document.getElementById('customer-id').value;
    
    // OFFLINE
    if (!navigator.onLine) {
        console.log('📴 Offline — letting Firebase local cache handle the entry');
        
        const localId = 'local_' + Date.now();
        const laundryOrder = {
            ...formData,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        };
        
        if (customerId) {
            try {
                database.ref('customers/' + customerId).update(laundryOrder);
            } catch (e) { /* still queued */ }
            
            addToOfflineQueue({
                localId: localId,
                type: 'edit_order',
                targetId: customerId,
                data: { ...laundryOrder, _offline: true, _pendingSync: true },
                timestamp: Date.now()
            });
            
            const idx = allCustomers.findIndex(c => c.id === customerId);
            if (idx !== -1) {
                allCustomers[idx] = { ...allCustomers[idx], ...laundryOrder, _offline: true, _pendingSync: true };
            }
            sortAndRenderCustomers();
            
        } else {
            try {
                database.ref('customers').push(laundryOrder);
            } catch (e) { /* still queued */ }
            
            addToOfflineQueue({
                localId: localId,
                type: 'new_order',
                data: laundryOrder,
                timestamp: Date.now()
            });
        }
        
        document.getElementById('customer-modal').style.display = 'none';
        document.getElementById('customer-form').reset();
        document.getElementById('customer-id').value = '';
        document.getElementById('customer-date-input').valueAsDate = new Date();
        document.getElementById('customer-modal').removeAttribute('data-quick-add');
        
        hideLoading();
        showOfflineToast('📴 Saved offline — will sync when online', 'warning');
        return;
    }
    
    // ONLINE
    if (customerId) {
        database.ref('customers/' + customerId).update({
            ...formData,
            updatedAt: firebase.database.ServerValue.TIMESTAMP
        })
        .then(async () => {
            document.getElementById('customer-modal').style.display = 'none';
            document.getElementById('customer-form').reset();
            document.getElementById('customer-id').value = '';
            document.getElementById('customer-date-input').valueAsDate = new Date();
            document.getElementById('customer-modal').removeAttribute('data-quick-add');

            // 🆕 Backfill: if email/phone changed on an edited order, keep profile in sync
            if (typeof ensureProfileForCustomer === 'function') {
                await ensureProfileForCustomer({
                    name: formData.name,
                    email: formData.email,
                    phone: formData.phone
                });
            }
        })
        .catch(error => {
            alert('Error updating family member');
        })
        .finally(() => {
            hideLoading();
        });
    } else {
        if (isQuickAdd) {
            const laundryOrder = {
                name: formData.name,
                email: formData.email,
                items: formData.items,
                date: formData.date,
                points: formData.points,
                ready: formData.ready,
                collected: formData.collected,
                createdAt: firebase.database.ServerValue.TIMESTAMP,
                updatedAt: firebase.database.ServerValue.TIMESTAMP
            };
            
            database.ref('customers').push(laundryOrder)
                .then(async () => {
                    document.getElementById('customer-modal').style.display = 'none';
                    document.getElementById('customer-form').reset();
                    document.getElementById('customer-date-input').valueAsDate = new Date();
                    document.getElementById('customer-modal').removeAttribute('data-quick-add');

                    // 🆕 Auto-create profile
                    if (typeof ensureProfileForCustomer === 'function') {
                        await ensureProfileForCustomer({
                            name: formData.name,
                            email: formData.email,
                            phone: formData.phone
                        });
                    }

                    loadCustomerProfiles();
                })
                .catch(error => {
                    alert('Error adding laundry order: ' + error.message);
                })
                .finally(() => {
                    hideLoading();
                });
        } else {
            const phone = document.getElementById('customer-phone-input').value.trim();
            
            if (phone) {
                database.ref('users').orderByChild('phone').equalTo(phone).once('value')
                    .then(phoneSnapshot => {
                        let existingUserId = null;
                        
                        if (phoneSnapshot.exists()) {
                            phoneSnapshot.forEach(userSnapshot => {
                                const user = userSnapshot.val();
                                if (user.email === formData.email) {
                                    existingUserId = userSnapshot.key;
                                }
                            });
                        }
                        
                        if (existingUserId) {
                            const laundryOrder = {
                                name: formData.name,
                                email: formData.email,
                                items: formData.items,
                                date: formData.date,
                                points: formData.points,
                                ready: formData.ready,
                                collected: formData.collected,
                                createdAt: firebase.database.ServerValue.TIMESTAMP,
                                updatedAt: firebase.database.ServerValue.TIMESTAMP
                            };
                            return database.ref('customers').push(laundryOrder);
                        } else {
                            const userId = database.ref('users').push().key;
                            const userData = {
                                name: formData.name,
                                email: formData.email,
                                phone: phone,
                                role: 'customer',
                                createdAt: firebase.database.ServerValue.TIMESTAMP
                            };
                            
                            return database.ref('users/' + userId).set(userData)
                                .then(() => {
                                    const laundryOrder = {
                                        name: formData.name,
                                        email: formData.email,
                                        items: formData.items,
                                        date: formData.date,
                                        points: formData.points,
                                        ready: formData.ready,
                                        collected: formData.collected,
                                        createdAt: firebase.database.ServerValue.TIMESTAMP,
                                        updatedAt: firebase.database.ServerValue.TIMESTAMP
                                    };
                                    return database.ref('customers').push(laundryOrder);
                                });
                        }
                    })
                    .then(async () => {
                        document.getElementById('customer-modal').style.display = 'none';
                        document.getElementById('customer-form').reset();
                        document.getElementById('customer-date-input').valueAsDate = new Date();
                        document.getElementById('customer-modal').removeAttribute('data-quick-add');

                        // 🆕 Auto-create profile
                        if (typeof ensureProfileForCustomer === 'function') {
                            await ensureProfileForCustomer({
                                name: formData.name,
                                email: formData.email,
                                phone: formData.phone
                            });
                        }

                        loadCustomerProfiles();
                    })
                    .catch(error => {
                        alert('Error adding family member: ' + error.message);
                    })
                    .finally(() => {
                        hideLoading();
                    });
            } else {
                const laundryOrder = {
                    name: formData.name,
                    email: formData.email,
                    items: formData.items,
                    date: formData.date,
                    points: formData.points,
                    ready: formData.ready,
                    collected: formData.collected,
                    createdAt: firebase.database.ServerValue.TIMESTAMP,
                    updatedAt: firebase.database.ServerValue.TIMESTAMP
                };
                
                database.ref('customers').push(laundryOrder)
                    .then(async () => {
                        document.getElementById('customer-modal').style.display = 'none';
                        document.getElementById('customer-form').reset();
                        document.getElementById('customer-date-input').valueAsDate = new Date();
                        document.getElementById('customer-modal').removeAttribute('data-quick-add');

                        // 🆕 Auto-create profile
                        if (typeof ensureProfileForCustomer === 'function') {
                            await ensureProfileForCustomer({
                                name: formData.name,
                                email: formData.email,
                                phone: formData.phone
                            });
                        }

                        loadCustomerProfiles();
                    })
                    .catch(error => {
                        alert('Error adding family member: ' + error.message);
                    })
                    .finally(() => {
                        hideLoading();
                    });
            }
        }
    }
}

// =============================================
// DELETE CUSTOMER
// =============================================
function deleteCustomer(customerId) {
    if (!confirm('Are you sure you want to whack this family member?')) return;
    
    showLoading();
    
    // Grab email/phone before delete so we can clean up the profile afterward
    const customer = allCustomers.find(c => c.id === customerId);
    const customerEmail = customer ? customer.email : '';
    const customerPhone = customer ? customer.phoneFromUser : '';
    
    if (!navigator.onLine) {
        try {
            database.ref('customers/' + customerId).remove();
        } catch (e) { /* still queued */ }
        
        addToOfflineQueue({
            localId: 'del_' + Date.now(),
            type: 'delete_order',
            targetId: customerId,
            timestamp: Date.now()
        });
        
        allCustomers = allCustomers.filter(c => c.id !== customerId);
        renderCustomers(allCustomers);
        _persistCustomersCache();
        
        hideLoading();
        showOfflineToast('📴 Delete queued — will sync when online', 'warning');
        return;
    }
    
   database.ref('customers/' + customerId).remove()
    .then(() => {
        hideLoading();
    })
        .catch(error => {
            hideLoading();
            alert('Error deleting family member');
        });
}

function openAddPointsModal(customerId, customerEmail) {
    document.getElementById('points-customer-id').value = customerId;
    document.getElementById('points-customer-email').value = customerEmail;
    document.getElementById('points-modal').style.display = 'flex';
    document.getElementById('points-amount').focus();
}

// =============================================
// HANDLE POINTS SUBMIT
// =============================================
function handlePointsSubmit(e) {
    e.preventDefault();
    
    const customerId = document.getElementById('points-customer-id').value;
    const customerEmail = document.getElementById('points-customer-email').value;
    const pointsToAdd = parseInt(document.getElementById('points-amount').value);
    const reason = document.getElementById('points-reason').value.trim();
    
    if (!customerId || isNaN(pointsToAdd) || pointsToAdd <= 0) {
        alert('Please enter a valid respect amount');
        return;
    }
    
    showLoading();
    
    const timestamp = Date.now();
    const pointsData = {
        customerId: customerId,
        customerEmail: customerEmail,
        pointsAdded: pointsToAdd,
        reason: reason || 'No reason provided',
        addedBy: auth.currentUser.email || 'Don',
        timestamp: timestamp
    };
    
    if (!navigator.onLine) {
        try {
            database.ref('pointsHistory/' + timestamp).set(pointsData);
        } catch (e) { /* still queued */ }
        
        addToOfflineQueue({
            localId: 'pts_' + timestamp,
            type: 'points',
            data: pointsData,
            timestamp: timestamp
        });
        
        const idx = allCustomerProfiles.findIndex(c => c.email === customerEmail);
        if (idx !== -1) {
            allCustomerProfiles[idx].currentBalance = (allCustomerProfiles[idx].currentBalance || 0) + pointsToAdd;
            renderCustomerProfiles(allCustomerProfiles);
            if (window.dsCache) window.dsCache.setProfiles(allCustomerProfiles);
        }
        
        document.getElementById('points-modal').style.display = 'none';
        document.getElementById('points-form').reset();
        hideLoading();
        showOfflineToast(`📴 +${pointsToAdd} respect queued — will sync when online`, 'warning');
        return;
    }
    
    database.ref('pointsHistory/' + timestamp).set(pointsData)
        .then(() => {
            document.getElementById('points-modal').style.display = 'none';
            document.getElementById('points-form').reset();
            
            hideLoading();
            loadCustomerProfiles();
        })
        .catch(error => {
            hideLoading();
            alert('Error granting respect: ' + error.message);
        });
}

function openRedeemModal(customerId, customerEmail) {
    document.getElementById('redeem-customer-id').value = customerId;
    document.getElementById('redeem-customer-email').value = customerEmail;
    
    calculateCustomerActualBalance(customerEmail)
        .then(currentBalance => {
            document.getElementById('points-balance-display').textContent = currentBalance;
            document.getElementById('redeem-amount').max = currentBalance;
            document.getElementById('redeem-modal').style.display = 'flex';
            document.getElementById('redeem-amount').focus();
        })
        .catch(error => {
            alert('Error calculating respect balance');
        });
}

// =============================================
// HANDLE REDEEM SUBMIT
// =============================================
function handleRedeemSubmit(e) {
    e.preventDefault();
    
    const customerId = document.getElementById('redeem-customer-id').value;
    const customerEmail = document.getElementById('redeem-customer-email').value;
    const pointsToRedeem = parseInt(document.getElementById('redeem-amount').value);
    const reason = document.getElementById('redeem-reason').value.trim();
    
    if (!customerId || isNaN(pointsToRedeem) || pointsToRedeem <= 0 || !reason) {
        alert('Please fill all fields correctly');
        return;
    }
    
    showLoading();
    
    const redemptionData = {
        customerId: customerId,
        customerEmail: customerEmail,
        pointsUsed: pointsToRedeem,
        reward: reason,
        redeemedBy: auth.currentUser.email || 'Don',
        timestamp: Date.now()
    };
    
    if (!navigator.onLine) {
        try {
            database.ref('redemptions/' + Date.now()).set(redemptionData);
        } catch (e) { /* still queued */ }
        
        addToOfflineQueue({
            localId: 'red_' + Date.now(),
            type: 'redemption',
            data: redemptionData,
            timestamp: redemptionData.timestamp
        });
        
        const idx = allCustomerProfiles.findIndex(c => c.email === customerEmail);
        if (idx !== -1) {
            allCustomerProfiles[idx].currentBalance = (allCustomerProfiles[idx].currentBalance || 0) - pointsToRedeem;
            renderCustomerProfiles(allCustomerProfiles);
            if (window.dsCache) window.dsCache.setProfiles(allCustomerProfiles);
        }
        
        document.getElementById('redeem-modal').style.display = 'none';
        document.getElementById('redeem-form').reset();
        hideLoading();
        showOfflineToast(`📴 -${pointsToRedeem} respect queued — will sync when online`, 'warning');
        return;
    }
    
    calculateCustomerActualBalance(customerEmail)
        .then(currentBalance => {
            if (pointsToRedeem > currentBalance) {
                throw new Error('Not enough respect points');
            }
            
            return database.ref('redemptions/' + Date.now()).set(redemptionData);
        })
        .then(() => {
            document.getElementById('redeem-modal').style.display = 'none';
            document.getElementById('redeem-form').reset();
            
            hideLoading();
            loadCustomerProfiles();
        })
        .catch(error => {
            hideLoading();
            alert('Error spending respect: ' + error.message);
        });
}

function openHistoryModal(customerId, customerEmail) {
    const customer = allCustomerProfiles.find(c => c.id === customerId);
    if (!customer) {
        alert('Family member not found');
        return;
    }
    
    currentHistoryCustomerId = customerId;
    
    document.getElementById('history-title').textContent = `History: ${customer.name}`;
    document.getElementById('history-customer-name').textContent = customer.name;
    document.getElementById('history-customer-phone').textContent = customer.phone;
    document.getElementById('history-customer-email').textContent = customer.email;
    
    let quickAddContainer = document.getElementById('history-quick-add-container');
    if (!quickAddContainer) {
        quickAddContainer = document.createElement('div');
        quickAddContainer.id = 'history-quick-add-container';
        quickAddContainer.style.margin = '15px 0';
        quickAddContainer.style.textAlign = 'center';
        
        const quickAddBtn = document.createElement('button');
        quickAddBtn.id = 'history-quick-add-btn';
        quickAddBtn.className = 'btn btn-primary';
        quickAddBtn.style.backgroundColor = '#2a6b47';
        quickAddBtn.style.padding = '10px 20px';
        quickAddBtn.innerHTML = '🧺 Quick Add Clothes for this Member';
        quickAddBtn.onclick = () => {
            document.getElementById('history-modal').style.display = 'none';
            openQuickAddFromHistory(customer.email, customer.name);
        };
        
        quickAddContainer.appendChild(quickAddBtn);
        
        const customerDetailsDiv = document.querySelector('#history-modal .customer-details');
        if (customerDetailsDiv) {
            customerDetailsDiv.insertAdjacentElement('afterend', quickAddContainer);
        }
    } else {
        const btn = document.getElementById('history-quick-add-btn');
        if (btn) {
            btn.onclick = () => {
                document.getElementById('history-modal').style.display = 'none';
                openQuickAddFromHistory(customer.email, customer.name);
            };
        }
    }
    
    document.getElementById('history-modal').style.display = 'flex';
    
    loadCustomerHistory(customerId, customer.email);
}

function openQuickAddFromHistory(customerEmail, customerName) {
    showLoading();
    
    document.getElementById('modal-title').textContent = `Quick Add - ${customerName}`;
    document.getElementById('customer-form').reset();
    document.getElementById('customer-id').value = '';
    
    document.getElementById('customer-name-input').value = customerName || '';
    document.getElementById('customer-email-input').value = customerEmail || '';
    document.getElementById('customer-date-input').valueAsDate = new Date();
    document.getElementById('customer-points-input').value = '0';
    document.getElementById('customer-status-input').value = 'pending';
    
    document.getElementById('phone-field-group').style.display = 'none';
    document.getElementById('customer-phone-input').required = false;
    document.getElementById('customer-phone-input').value = '';
    
    document.getElementById('customer-modal').setAttribute('data-quick-add', 'true');
    document.getElementById('customer-modal').style.display = 'flex';
    
    setTimeout(() => {
        document.getElementById('customer-items-input').focus();
    }, 100);
    
    hideLoading();
}

function loadCustomerHistory(customerId, customerEmail) {
    let totalVisits = 0;
    let totalOrders = 0;
    let totalPointsEarnedFromClothes = 0;
    let totalPointsEarnedFromManual = 0;
    let totalPointsRedeemed = 0;
    
    const pointsHistoryList = document.getElementById('admin-points-history-list');
    const orderHistoryList = document.getElementById('order-history-list');
    const redemptionHistoryList = document.getElementById('redemption-history-list');
    
    database.ref('customers').orderByChild('email').equalTo(customerEmail).once('value')
        .then(ordersSnapshot => {
            orderHistoryList.innerHTML = '';
            
            if (!ordersSnapshot.exists()) {
                orderHistoryList.innerHTML = '<div style="padding: 20px; text-align: center; color: #888;">No operation history found.</div>';
            } else {
                let orders = [];
                ordersSnapshot.forEach(orderSnapshot => {
                    const order = orderSnapshot.val();
                    order.id = orderSnapshot.key;
                    orders.push(order);
                    
                    totalOrders++;
                    totalVisits++;
                    totalPointsEarnedFromClothes += parseInt(order.points) || 0;
                });
                
                document.getElementById('order-count').textContent = `${totalOrders} operations`;
                
                orders.sort((a, b) => {
                    const dateA = a.date || a.createdAt || 0;
                    const dateB = b.date || b.createdAt || 0;
                    return new Date(dateB) - new Date(dateA);
                });
                
                orders.forEach(order => {
                    const orderDate = order.date ? new Date(order.date).toLocaleDateString() : 
                                   (order.createdAt ? new Date(order.createdAt).toLocaleDateString() : 'N/A');
                    
                    const historyItem = document.createElement('div');
                    historyItem.className = 'history-item';
                    historyItem.innerHTML = `
                        <div class="history-date">${orderDate}</div>
                        <div class="history-action">Operation: ${order.items || 'N/A'}</div>
                        <div class="history-details">
                            Status: ${getStatusText(order)} | 
                            Respect Points: ${order.points || 0}
                        </div>
                    `;
                    orderHistoryList.appendChild(historyItem);
                });
            }
        })
        .catch(error => {
            document.getElementById('order-history-list').innerHTML = '<div style="padding: 20px; text-align: center; color: #ff6b6b;">Error loading operation history</div>';
        });

    database.ref('pointsHistory').once('value')
        .then(pointsHistorySnapshot => {
            pointsHistoryList.innerHTML = '';
            
            if (!pointsHistorySnapshot.exists()) {
                pointsHistoryList.innerHTML = '<div style="padding: 20px; text-align: center; color: #888;">No respect history found.</div>';
                return;
            }
            
            let pointsHistory = [];
            let customerPointsFound = 0;
            
            pointsHistorySnapshot.forEach(pointSnapshot => {
                const point = pointSnapshot.val();
                const pointKey = pointSnapshot.key;
                
                const matchesCustomer = 
                    (point.customerEmail && point.customerEmail === customerEmail) || 
                    (point.email && point.email === customerEmail);
                
                if (matchesCustomer) {
                    pointsHistory.push({ ...point, id: pointKey });
                    customerPointsFound++;
                    totalPointsEarnedFromManual += parseInt(point.pointsAdded) || 0;
                }
            });
            
            document.getElementById('admin-points-count').textContent = `${customerPointsFound} events`;
            
            if (customerPointsFound === 0) {
                pointsHistoryList.innerHTML = '<div style="padding: 20px; text-align: center; color: #888;">No respect history found for this member.</div>';
                return;
            }
            
            pointsHistory.sort((a, b) => {
                const timeA = a.timestamp || a.id || 0;
                const timeB = b.timestamp || b.id || 0;
                return timeB - timeA;
            });
            
            pointsHistory.forEach(point => {
                const pointDate = point.timestamp ? 
                    new Date(point.timestamp).toLocaleDateString() : 'Date not available';
                
                const points = point.pointsAdded || 0;
                const reason = point.reason || 'No reason provided';
                const addedBy = point.addedBy || 'Don';
                
                const historyItem = document.createElement('div');
                historyItem.className = 'history-item';
                historyItem.innerHTML = `
                    <div class="history-date">${pointDate}</div>
                    <div class="history-action">
                        <span class="points-added">+${points} respect</span>
                    </div>
                    <div class="history-details">
                        Reason: ${reason} | Granted by: ${addedBy}
                    </div>
                `;
                pointsHistoryList.appendChild(historyItem);
            });
        })
        .catch(error => {
            pointsHistoryList.innerHTML = '<div style="padding: 20px; text-align: center; color: #ff6b6b;">Error loading respect history</div>';
        });

    database.ref('redemptions').orderByChild('customerEmail').equalTo(customerEmail).once('value')
        .then(redemptionsSnapshot => {
            redemptionHistoryList.innerHTML = '';
            
            if (!redemptionsSnapshot.exists()) {
                redemptionHistoryList.innerHTML = '<div style="padding: 20px; text-align: center; color: #888;">No spending history found.</div>';
            } else {
                let redemptions = [];
                redemptionsSnapshot.forEach(redemptionSnapshot => {
                    const redemption = redemptionSnapshot.val();
                    redemption.id = redemptionSnapshot.key;
                    redemptions.push(redemption);
                    
                    totalPointsRedeemed += parseInt(redemption.pointsUsed) || 0;
                });
                
                document.getElementById('redemption-count').textContent = `${redemptions.length} spendings`;
                
                redemptions.sort((a, b) => b.timestamp - a.timestamp);
                
                redemptions.forEach(redemption => {
                    const redemptionDate = redemption.timestamp ? new Date(redemption.timestamp).toLocaleDateString() : 'N/A';
                    
                    const historyItem = document.createElement('div');
                    historyItem.className = 'history-item';
                    historyItem.innerHTML = `
                        <div class="history-date">${redemptionDate}</div>
                        <div class="history-action">
                            <span class="points-redeemed">-${redemption.pointsUsed || 0} respect</span>
                        </div>
                        <div class="history-details">
                            Reward: ${redemption.reward || 'N/A'} | 
                            Spent with: ${redemption.redeemedBy || 'Don'}
                        </div>
                    `;
                    redemptionHistoryList.appendChild(historyItem);
                });
            }
            
            const totalPointsEarned = totalPointsEarnedFromClothes + totalPointsEarnedFromManual;
            const pointsBalance = totalPointsEarned - totalPointsRedeemed;
            
            document.getElementById('total-visits').textContent = totalVisits;
            document.getElementById('total-orders').textContent = totalOrders;
            document.getElementById('total-points-earned').textContent = totalPointsEarned;
            document.getElementById('total-points-redeemed').textContent = totalPointsRedeemed;
            
            document.getElementById('history-customer-points-earned').textContent = totalPointsEarned;
            document.getElementById('history-customer-points-balance').textContent = pointsBalance;
        })
        .catch(error => {
            document.getElementById('redemption-history-list').innerHTML = '<div style="padding: 20px; text-align: center; color: #ff6b6b;">Error loading spending history</div>';
        });
}

function getStatusText(order) {
    if (order.collected) return 'Completed';
    if (order.ready) return 'Ready for pickup';
    return 'In progress';
}

function filterCustomers() {
    const searchTerm = document.getElementById('search-input').value.toLowerCase().trim();
    
    if (!searchTerm) {
        renderCustomers(allCustomers);
        return;
    }
    
    const filtered = allCustomers.filter(customer => {
        const nameMatch = customer.name && customer.name.toLowerCase().includes(searchTerm);
        const emailMatch = customer.email && customer.email.toLowerCase().includes(searchTerm);
        const itemsMatch = customer.items && customer.items.toLowerCase().includes(searchTerm);
        const statusMatch = formatStatus(customer).toLowerCase().includes(searchTerm);
        const pointsMatch = customer.points && customer.points.toString().includes(searchTerm);
        const phoneMatch = customer.phoneFromUser && String(customer.phoneFromUser).toLowerCase().includes(searchTerm); 
        const paymentMatch = getPaymentStatus(customer).text.toLowerCase().includes(searchTerm);
        
        return nameMatch || emailMatch || itemsMatch || statusMatch || pointsMatch || phoneMatch || paymentMatch;
    });
    
    renderCustomers(filtered);
}

function filterCustomerProfiles() {
    const searchTerm = document.getElementById('customer-search-input').value.toLowerCase().trim();
    
    if (!searchTerm) {
        renderCustomerProfiles(allCustomerProfiles);
        return;
    }
    
    const filtered = allCustomerProfiles.filter(customer => {
        const nameMatch = customer.name && customer.name.toLowerCase().includes(searchTerm);
        const phoneMatch = customer.phoneFromUser && String(customer.phoneFromUser).toLowerCase().includes(searchTerm);
        const emailMatch = customer.email && customer.email.toLowerCase().includes(searchTerm);
        
        return nameMatch || phoneMatch || emailMatch;
    });
    
    renderCustomerProfiles(filtered);
}

function setupEventListeners() {
    document.getElementById('add-customer-btn').addEventListener('click', openAddCustomerModal);
    document.getElementById('close-modal').addEventListener('click', () => {
        document.getElementById('customer-modal').style.display = 'none';
    });
    document.getElementById('close-points-modal').addEventListener('click', () => {
        document.getElementById('points-modal').style.display = 'none';
    });
    document.getElementById('close-redeem-modal').addEventListener('click', () => {
        document.getElementById('redeem-modal').style.display = 'none';
    });
    document.getElementById('close-history-modal').addEventListener('click', () => {
        document.getElementById('history-modal').style.display = 'none';
    });
    
    document.getElementById('mobile-back-btn').addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
        document.querySelectorAll('.tab-content').forEach(content => content.classList.remove('active'));
        document.querySelector('.tab[data-tab="orders"]').classList.add('active');
        document.getElementById('orders-tab').classList.add('active');
    });
    
    document.getElementById('customer-form').addEventListener('submit', handleFormSubmit);
    document.getElementById('points-form').addEventListener('submit', handlePointsSubmit);
    document.getElementById('redeem-form').addEventListener('submit', handleRedeemSubmit);
    
    document.getElementById('search-input').addEventListener('input', filterCustomers);
    document.getElementById('clear-search-btn').addEventListener('click', () => {
        document.getElementById('search-input').value = '';
        filterCustomers();
    });
    document.getElementById('customer-search-input').addEventListener('input', filterCustomerProfiles);
    document.getElementById('clear-customer-search-btn').addEventListener('click', () => {
        document.getElementById('customer-search-input').value = '';
        filterCustomerProfiles();
    });
    
    document.querySelectorAll('.tab').forEach(tab => {
        tab.addEventListener('click', () => {
            const tabName = tab.getAttribute('data-tab');
            document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
            tab.classList.add('active');
            document.querySelectorAll('.tab-content').forEach(content => content.classList.remove('active'));
            document.getElementById(`${tabName}-tab`).classList.add('active');
        });
    });
    
    window.addEventListener('click', (e) => {
        if (e.target === document.getElementById('customer-modal')) {
            document.getElementById('customer-modal').style.display = 'none';
        }
        if (e.target === document.getElementById('points-modal')) {
            document.getElementById('points-modal').style.display = 'none';
        }
        if (e.target === document.getElementById('redeem-modal')) {
            document.getElementById('redeem-modal').style.display = 'none';
        }
        if (e.target === document.getElementById('history-modal')) {
            document.getElementById('history-modal').style.display = 'none';
        }
    });
}

function showLoading() {
    document.getElementById('loading-indicator').style.display = 'flex';
}

function hideLoading() {
    document.getElementById('loading-indicator').style.display = 'none';
}

// =============================================
// 🔥 AUTH STATE LISTENER — offline fast-path
// =============================================
let _adminAuthHandled = false;

auth.onAuthStateChanged(async (user) => {
    if (_adminAuthHandled) return;
    
    const activePage = document.querySelector('.page.active');
    const isOnLoginPage = activePage && (
        activePage.id === 'customer-login' ||
        activePage.id === 'admin-login'
    );
    
    const isOnAdminDashboard = activePage && activePage.id === 'admin-landing';
    if (isOnAdminDashboard) {
        _adminAuthHandled = true;
        return;
    }
    
    _adminAuthHandled = true;
    
    // 🔥 OFFLINE FAST PATH — no Firebase calls at all
    if (!navigator.onLine) {
        console.log('📴 Offline — admin auth using cache');

        let userData = null;
        if (user) {
            userData = window.dsCache ? window.dsCache.getUser(user.uid) : null;
        }

        // If we know the last role was admin, route straight to dashboard
        const lastRole = window.dsCache ? window.dsCache.getRole() : localStorage.getItem('ds_last_role');

        if ((userData && userData.role === 'admin') || lastRole === 'admin') {
            if (isOnLoginPage) {
                console.log('👤 On login page — not auto-redirecting');
                return;
            }
            console.log('📴 Routing admin from cache');
            if (typeof dismissAuthGate === 'function') dismissAuthGate();
            showAdminLanding();
            initAdminDashboard();
            return;
        }

        console.log('📴 No admin cache — selection stays');
        return;
    }
    
    // 🔥 ONLINE PATH — normal flow
    if (user) {
        console.log('✅ Cached user detected (admin.js):', user.email);
        
        if (isOnLoginPage) {
            console.log('👤 User on login page — not auto-redirecting');
            return;
        }
        
        try {
            let userData = null;
            
            const readPromise = database.ref('users/' + user.uid).once('value');
            const timeoutPromise = new Promise((resolve) => 
                setTimeout(() => resolve('timeout'), 3000)
            );
            
            const result = await Promise.race([readPromise, timeoutPromise]);
            
            if (result === 'timeout') {
                userData = window.dsCache ? window.dsCache.getUser(user.uid) : null;
            } else if (result && result.val) {
                userData = result.val();
                if (userData && window.dsCache) {
                    window.dsCache.setUser(user.uid, userData);
                }
            }
            
            if (userData && userData.role === 'admin') {
                if (window.dsCache) window.dsCache.setRole('admin');
                if (typeof dismissAuthGate === 'function') dismissAuthGate();
                showAdminLanding();
                initAdminDashboard();
                return;
            } else if (userData && userData.role === 'customer') {
                return;
            } else if (!userData) {
                return;
            }
        } catch (error) {
            console.warn('⚠️ Error loading user data (admin):', error);
            return;
        }
    }
    
    console.log('ℹ️ No user (admin.js) — selection page stays');
});

window.onload = function() {
    setupEventListeners();
};

window.__logLoad && window.__logLoad('admin.js', 'ok');