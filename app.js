/**
 * موقع العروض — Storefront & Real-Time Shared Wallet Logic
 */

const CFG = window.APP_CONFIG;
const sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);

const STATE = {
  user: null,
  accessToken: null,
  profile: null,
  offers: [],
  activeCategory: 'all',
  authMode: 'login',
  isBanned: false,
  realtimeChannel: null,
  pollTimer: null,
  zeroModalShown: false,
  sessionToken: getOrCreateSessionToken(),
  fingerprint: getOrCreateFingerprint(),
};

const TIER_LABELS = {
  basic: 'عادي',
  plus: 'بلس',
  premium: 'بريميوم',
};

const TOPUP_STATUS_LABELS = {
  pending: 'قيد المراجعة',
  approved: 'تم الشحن',
  rejected: 'مرفوض',
};

function getOrCreateSessionToken() {
  let token = localStorage.getItem('offers_session_token');
  if (!token) {
    token = 'sess_' + crypto.randomUUID();
    localStorage.setItem('offers_session_token', token);
  }
  return token;
}

function getOrCreateFingerprint() {
  let fp = localStorage.getItem('offers_browser_fp');
  if (!fp) {
    const raw = [
      navigator.userAgent,
      navigator.language,
      screen.width + 'x' + screen.height,
      Intl.DateTimeFormat().resolvedOptions().timeZone || '',
      Math.random().toString(36).slice(2, 10),
    ].join('|');
    fp = btoa(unescape(encodeURIComponent(raw))).slice(0, 36);
    localStorage.setItem('offers_browser_fp', fp);
  }
  return fp;
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 3600);
}

function openModal(id) {
  document.getElementById(id)?.classList.add('open');
}

function closeModal(id) {
  document.getElementById(id)?.classList.remove('open');
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function workerFetch(path, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    'X-Session-Token': STATE.sessionToken,
    'X-Browser-Fingerprint': STATE.fingerprint,
    ...(STATE.accessToken ? { Authorization: `Bearer ${STATE.accessToken}` } : {}),
    ...(options.headers || {}),
  };
  const res = await fetch(`${CFG.WORKER_URL.replace(/\/$/, '')}${path}`, {
    ...options,
    headers,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

// ============================================================================
// INITIALIZATION & AUTH
// ============================================================================

document.addEventListener('DOMContentLoaded', async () => {
  document.getElementById('vfNumberHint').textContent = CFG.PAYMENT_INFO.vodafone_cash;
  document.getElementById('ipAddressHint').textContent = CFG.PAYMENT_INFO.instapay;
  document.getElementById('sessionBrowserLabel').value = detectBrowserLabel();

  await loadOffers();

  const { data } = await sb.auth.getSession();
  if (data?.session) {
    await onSignedIn(data.session);
  } else {
    updateAuthUI();
  }

  sb.auth.onAuthStateChange(async (event, session) => {
    if (event === 'SIGNED_IN' && session) {
      await onSignedIn(session);
    } else if (event === 'SIGNED_OUT') {
      onSignedOut();
    }
  });
});

function detectBrowserLabel() {
  const ua = navigator.userAgent;
  if (ua.includes('Edg')) return 'Microsoft Edge';
  if (ua.includes('Chrome')) return 'Google Chrome';
  if (ua.includes('Firefox')) return 'Mozilla Firefox';
  if (ua.includes('Safari')) return 'Apple Safari';
  return 'متصفح الويب';
}

async function onSignedIn(session) {
  STATE.user = session.user;
  STATE.accessToken = session.access_token;
  updateAuthUI();

  try {
    await runWorkerSecurityCheck();
  } catch (err) {
    console.error('Security check error:', err);
  }

  if (!STATE.isBanned) {
    await Promise.all([loadSessions(), loadUsageHistory(), loadTopupHistory()]);
    subscribeRealtimeBalance();
  }
  updateAuthUI();
}

function onSignedOut() {
  STATE.user = null;
  STATE.accessToken = null;
  STATE.profile = null;
  STATE.isBanned = false;
  if (STATE.realtimeChannel) {
    sb.removeChannel(STATE.realtimeChannel);
    STATE.realtimeChannel = null;
  }
  if (STATE.pollTimer) {
    clearInterval(STATE.pollTimer);
    STATE.pollTimer = null;
  }
  document.getElementById('warningBanner').classList.add('hidden');
  document.getElementById('zeroBalanceBanner').classList.add('hidden');
  document.getElementById('banOverlay').classList.add('hidden');
  updateAuthUI();
}

async function runWorkerSecurityCheck() {
  const res = await workerFetch('/api/security/check', {
    method: 'POST',
    body: JSON.stringify({
      fingerprint: STATE.fingerprint,
      session_token: STATE.sessionToken,
    }),
  });

  if (res.status === 403 && res.data?.is_banned) {
    STATE.isBanned = true;
    showBanLockScreen(res.data.reason || res.data.message);
    return;
  }

  if (res.ok && res.data?.profile) {
    STATE.profile = res.data.profile;
    if (res.data.trial_granted) {
      showToast('تمت إضافة 50 رسالة مجانية لحسابك بنجاح!');
    }
    if (res.data.security?.status === 'warning') {
      document.getElementById('warningBanner').classList.remove('hidden');
      openModal('warningModal');
    }
    syncWalletUI();
  }
}

function showBanLockScreen(reason) {
  const overlay = document.getElementById('banOverlay');
  const reasonBox = document.getElementById('banReasonBox');
  reasonBox.textContent = reason
    ? `السبب: ${reason} — فك الحظر يتم يدوياً فقط عبر التواصل مع المالك على تيليجرام ${CFG.TELEGRAM_SUPPORT}.`
    : `فك الحظر يتم يدوياً فقط عبر التواصل مع المالك على تيليجرام ${CFG.TELEGRAM_SUPPORT}.`;
  overlay.classList.remove('hidden');
}

function updateAuthUI() {
  const loggedIn = Boolean(STATE.user);
  document.getElementById('authOpenBtn').classList.toggle('hidden', loggedIn);
  document.getElementById('logoutBtn').classList.toggle('hidden', !loggedIn);
  document.getElementById('topupNavBtn').classList.toggle('hidden', !loggedIn);
  document.getElementById('navWalletPill').classList.toggle('hidden', !loggedIn);
  document.getElementById('liveTrackerBar').classList.toggle('hidden', !loggedIn);
  document.getElementById('workspaceGuestNotice').classList.toggle('hidden', loggedIn);
  document.getElementById('workspaceContent').classList.toggle('hidden', !loggedIn);
  document.getElementById('historySection').classList.toggle('hidden', !loggedIn);

  const isAdmin = Boolean(STATE.profile?.is_admin);
  document.getElementById('adminNavLink').classList.toggle('hidden', !isAdmin);

  if (STATE.profile) {
    syncWalletUI();
  }
}

function syncWalletUI() {
  if (!STATE.profile) return;
  const balance = Number(STATE.profile.message_balance || 0);
  const tier = STATE.profile.tier || 'basic';
  const tierText = TIER_LABELS[tier] || 'عادي';

  // Nav pill
  const navPill = document.getElementById('navWalletPill');
  document.getElementById('navBalanceCount').textContent = balance;
  const navTier = document.getElementById('navTierBadge');
  navTier.textContent = tierText;
  navTier.className = `tier-badge tier-${tier}`;

  navPill.classList.remove('low-balance', 'zero-balance');
  if (balance === 0) navPill.classList.add('zero-balance');
  else if (balance <= 5) navPill.classList.add('low-balance');

  // Persistent Live Tracker
  document.getElementById('trackerBalanceText').textContent = balance;
  const trackerTier = document.getElementById('trackerTierBadge');
  trackerTier.textContent = tierText;
  trackerTier.className = `tier-badge tier-${tier}`;

  const pct = Math.min(100, Math.round((balance / 50) * 100));
  const fill = document.getElementById('trackerProgressFill');
  fill.style.width = `${pct}%`;
  fill.classList.remove('low', 'zero');

  const lowBadge = document.getElementById('lowBalanceBadge');
  const zeroBadge = document.getElementById('zeroBalanceBadge');
  const zeroBanner = document.getElementById('zeroBalanceBanner');
  const sendBtn = document.getElementById('sendTestMsgBtn');

  if (balance <= 0) {
    fill.classList.add('zero');
    lowBadge.classList.add('hidden');
    zeroBadge.classList.remove('hidden');
    zeroBanner.classList.remove('hidden');
    if (sendBtn) sendBtn.disabled = true;
    if (!STATE.zeroModalShown) {
      STATE.zeroModalShown = true;
      openModal('zeroBalanceModal');
    }
  } else if (balance <= 5) {
    fill.classList.add('low');
    lowBadge.classList.remove('hidden');
    zeroBadge.classList.add('hidden');
    zeroBanner.classList.add('hidden');
    if (sendBtn) sendBtn.disabled = false;
    STATE.zeroModalShown = false;
  } else {
    lowBadge.classList.add('hidden');
    zeroBadge.classList.add('hidden');
    zeroBanner.classList.add('hidden');
    if (sendBtn) sendBtn.disabled = false;
    STATE.zeroModalShown = false;
  }
}

function subscribeRealtimeBalance() {
  if (!STATE.user) return;
  if (STATE.realtimeChannel) sb.removeChannel(STATE.realtimeChannel);

  STATE.realtimeChannel = sb
    .channel(`wallet-${STATE.user.id}`)
    .on(
      'postgres_changes',
      {
        event: 'UPDATE',
        schema: 'public',
        table: 'profiles',
        filter: `id=eq.${STATE.user.id}`,
      },
      (payload) => {
        if (payload.new) {
          STATE.profile = { ...STATE.profile, ...payload.new };
          syncWalletUI();
          if (payload.new.is_banned) {
            STATE.isBanned = true;
            showBanLockScreen(payload.new.ban_reason);
          }
        }
      }
    )
    .on(
      'postgres_changes',
      {
        event: 'INSERT',
        schema: 'public',
        table: 'credit_usage_logs',
        filter: `user_id=eq.${STATE.user.id}`,
      },
      () => {
        loadUsageHistory();
      }
    )
    .subscribe();

  // Fallback polling every 15s for environments where WebSocket is interrupted
  if (STATE.pollTimer) clearInterval(STATE.pollTimer);
  STATE.pollTimer = setInterval(async () => {
    if (!STATE.user || STATE.isBanned) return;
    const { data } = await sb.from('profiles').select('*').eq('id', STATE.user.id).single();
    if (data) {
      STATE.profile = data;
      syncWalletUI();
    }
  }, 15000);
}

// ============================================================================
// AUTH ACTIONS
// ============================================================================

function switchAuthMode(mode) {
  STATE.authMode = mode;
  const isSignup = mode === 'signup';
  document.getElementById('authModalTitle').textContent = isSignup ? 'إنشاء حساب جديد (50 رسالة مجانية)' : 'تسجيل الدخول';
  document.getElementById('signupOnlyFields').classList.toggle('hidden', !isSignup);
  document.getElementById('authSubmitBtn').textContent = isSignup ? 'إنشاء الحساب' : 'دخول';
  document.getElementById('tabLoginBtn').className = isSignup ? 'btn btn-outline btn-sm' : 'btn btn-primary btn-sm';
  document.getElementById('tabSignupBtn').className = isSignup ? 'btn btn-primary btn-sm' : 'btn btn-outline btn-sm';
}

async function handleAuthSubmit(e) {
  e.preventDefault();
  const email = document.getElementById('authEmail').value.trim();
  const password = document.getElementById('authPassword').value;

  if (STATE.authMode === 'signup') {
    const fullName = document.getElementById('authFullName').value.trim();
    const phone = document.getElementById('authPhone').value.trim();
    const { data, error } = await sb.auth.signUp({
      email,
      password,
      options: { data: { full_name: fullName, phone } },
    });
    if (error) {
      showToast('خطأ في التسجيل: ' + error.message);
      return;
    }
    closeModal('authModal');
    if (data?.session) {
      showToast('تم إنشاء الحساب بنجاح!');
    } else {
      showToast('تم التسجيل! يرجى تأكيد البريد الإلكتروني ثم تسجيل الدخول.');
    }
  } else {
    const { error } = await sb.auth.signInWithPassword({ email, password });
    if (error) {
      showToast('بيانات الدخول غير صحيحة: ' + error.message);
      return;
    }
    closeModal('authModal');
    showToast('مرحباً بعودتك!');
  }
}

async function handleLogout() {
  await sb.auth.signOut();
  showToast('تم تسجيل الخروج');
}

function handleStarterAction() {
  if (!STATE.user) {
    switchAuthMode('signup');
    openModal('authModal');
  } else {
    document.getElementById('workspaceSection').scrollIntoView({ behavior: 'smooth' });
  }
}

// ============================================================================
// MULTI-BROWSER SESSIONS & ATOMIC CREDIT DEDUCTION
// ============================================================================

async function handleRegisterSession(e) {
  e.preventDefault();
  if (STATE.isBanned) return;
  const browser_label = document.getElementById('sessionBrowserLabel').value.trim();
  const sender_number = document.getElementById('sessionSenderNumber').value.trim();

  const res = await workerFetch('/api/sessions/register', {
    method: 'POST',
    body: JSON.stringify({
      session_token: STATE.sessionToken,
      browser_label,
      sender_number,
    }),
  });

  if (!res.ok) {
    showToast(res.data?.message || 'تعذر حفظ الجلسة');
    return;
  }
  showToast('تم ربط رقم الإرسال بهذا المتصفح بنجاح');
  await loadSessions();
}

async function loadSessions() {
  if (!STATE.user) return;
  const res = await workerFetch('/api/sessions/list', { method: 'GET' });
  const container = document.getElementById('sessionsList');
  const sessions = res.data?.sessions || [];

  if (sessions.length === 0) {
    container.innerHTML = '<p style="color:var(--text-muted);font-size:0.9rem;">لا توجد متصفحات مرتبطة بعد. قم بربط رقم الإرسال لهذا المتصفح.</p>';
    return;
  }

  container.innerHTML = sessions
    .map((s) => {
      const isCurrent = s.session_token === STATE.sessionToken;
      return `
        <div class="session-item">
          <div>
            <div style="font-weight:800;color:var(--navy);">
              ${escapeHtml(s.browser_label)}
              ${isCurrent ? '<span class="tier-badge tier-plus" style="margin-right:6px;">المتصفح الحالي</span>' : ''}
            </div>
            <div style="font-size:0.84rem;color:var(--text-secondary);">رقم الإرسال: <strong>${escapeHtml(s.sender_number)}</strong></div>
          </div>
          <button class="btn btn-danger-outline btn-sm" onclick="removeSession('${escapeHtml(s.session_token)}')">فصل</button>
        </div>
      `;
    })
    .join('');
}

async function removeSession(sessionToken) {
  await workerFetch('/api/sessions/remove', {
    method: 'POST',
    body: JSON.stringify({ session_token: sessionToken }),
  });
  showToast('تم فصل الجلسة');
  await loadSessions();
}

async function handleSendTestMessage() {
  if (STATE.isBanned) return;
  if (!STATE.profile || STATE.profile.message_balance <= 0) {
    openModal('zeroBalanceModal');
    return;
  }

  const res = await workerFetch('/api/credits/deduct', {
    method: 'POST',
    body: JSON.stringify({
      amount: 1,
      session_token: STATE.sessionToken,
    }),
  });

  if (!res.ok) {
    if (res.data?.error === 'INSUFFICIENT_BALANCE') {
      STATE.profile.message_balance = 0;
      syncWalletUI();
      openModal('zeroBalanceModal');
      return;
    }
    showToast(res.data?.message || 'تعذر خصم الرصيد');
    return;
  }

  STATE.profile.message_balance = res.data.new_balance;
  syncWalletUI();
  await loadUsageHistory();
  showToast(`تم الإرسال بنجاح! الرصيد المتبقي: ${res.data.new_balance} رسالة`);
}

// ============================================================================
// OFFERS & ORDERS
// ============================================================================

async function loadOffers() {
  const { data, error } = await sb
    .from('offers')
    .select('*')
    .eq('is_active', true)
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: false });

  if (error) {
    document.getElementById('offersGrid').innerHTML = '<div class="card">تعذر تحميل العروض حالياً.</div>';
    return;
  }
  STATE.offers = data || [];
  renderOffers();
}

function setCategoryFilter(cat, btn) {
  STATE.activeCategory = cat;
  document.querySelectorAll('#categoryPills .pill-btn').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  renderOffers();
}

function renderOffers() {
  const q = (document.getElementById('offerSearchInput').value || '').trim().toLowerCase();
  const grid = document.getElementById('offersGrid');

  const filtered = STATE.offers.filter((o) => {
    const matchesCat = STATE.activeCategory === 'all' || o.category === STATE.activeCategory;
    const matchesQ =
      !q ||
      (o.title || '').toLowerCase().includes(q) ||
      (o.description || '').toLowerCase().includes(q) ||
      (o.category || '').toLowerCase().includes(q);
    return matchesCat && matchesQ;
  });

  if (filtered.length === 0) {
    grid.innerHTML = '<div class="card" style="grid-column:1/-1;text-align:center;">لا توجد عروض مطابقة لبحثك حالياً.</div>';
    return;
  }

  grid.innerHTML = filtered
    .map((o) => {
      const tier = o.required_tier || 'basic';
      return `
        <article class="offer-card">
          <div class="offer-media">
            ${
              o.image_url
                ? `<img src="${escapeHtml(o.image_url)}" alt="${escapeHtml(o.title)}" loading="lazy" />`
                : `<div class="offer-media-placeholder">${escapeHtml(o.category)}</div>`
            }
            ${o.badge_text ? `<span class="offer-badge">${escapeHtml(o.badge_text)}</span>` : ''}
          </div>
          <div class="offer-body">
            <div class="offer-meta">
              <span>${escapeHtml(o.category)}</span>
              <span class="tier-badge tier-${tier}">${TIER_LABELS[tier] || 'عادي'}</span>
            </div>
            <h4 class="offer-title">${escapeHtml(o.title)}</h4>
            <p class="offer-desc">${escapeHtml(o.description)}</p>
            <div class="offer-footer">
              <div class="price-box">
                <span class="price-offer">${Number(o.offer_price).toFixed(2)}</span>
                <span class="price-original">${Number(o.original_price).toFixed(2)}</span>
              </div>
              <button class="btn btn-primary btn-sm" onclick="openOrderModal('${o.id}')">اطلب العرض</button>
            </div>
          </div>
        </article>
      `;
    })
    .join('');
}

function openOrderModal(offerId) {
  if (STATE.isBanned) return;
  const offer = STATE.offers.find((o) => o.id === offerId);
  if (!offer) return;

  document.getElementById('orderOfferId').value = offer.id;
  document.getElementById('orderOfferTitle').textContent = offer.title;
  document.getElementById('orderOfferPrice').textContent = `سعر العرض: ${Number(offer.offer_price).toFixed(2)}`;
  if (STATE.profile) {
    document.getElementById('orderCustomerName').value = STATE.profile.full_name || '';
    document.getElementById('orderCustomerPhone').value = STATE.profile.phone || '';
  }
  openModal('orderModal');
}

async function handleOrderSubmit(e) {
  e.preventDefault();
  if (STATE.isBanned) return;

  const offerId = document.getElementById('orderOfferId').value;
  const offer = STATE.offers.find((o) => o.id === offerId);
  if (!offer) return;

  const { error } = await sb.from('offer_orders').insert({
    offer_id: offer.id,
    user_id: STATE.user?.id || null,
    customer_name: document.getElementById('orderCustomerName').value.trim(),
    customer_phone: document.getElementById('orderCustomerPhone').value.trim(),
    notes: document.getElementById('orderNotes').value.trim(),
    price_at_order: offer.offer_price,
    status: 'pending',
  });

  if (error) {
    showToast('تعذر إرسال الطلب: ' + error.message);
    return;
  }

  closeModal('orderModal');
  document.getElementById('orderForm').reset();
  showToast('تم تسجيل طلبك بنجاح! سيتواصل معك فريقنا قريباً.');
}

// ============================================================================
// MANUAL TOP-UP / UPGRADE REQUESTS
// ============================================================================

function openTopupModal(defaultTier = 'plus') {
  if (!STATE.user) {
    openModal('authModal');
    return;
  }
  if (STATE.isBanned) return;
  document.getElementById('topupTierSelect').value = defaultTier;
  syncTopupAmount();
  openModal('topupModal');
}

function syncTopupAmount() {
  const tier = document.getElementById('topupTierSelect').value;
  document.getElementById('topupAmount').value = tier === 'premium' ? '15' : '7.5';
}

async function handleTopupSubmit(e) {
  e.preventDefault();
  if (!STATE.user || STATE.isBanned) return;

  const requested_tier = document.getElementById('topupTierSelect').value;
  const payment_method = document.getElementById('topupPaymentMethod').value;
  const amount_paid = parseFloat(document.getElementById('topupAmount').value);
  const sender_number = document.getElementById('topupSenderNumber').value.trim();
  const reference_code = document.getElementById('topupRefCode').value.trim();
  const notes = document.getElementById('topupNotes').value.trim();

  const { error } = await sb.from('topup_requests').insert({
    user_id: STATE.user.id,
    requested_tier,
    pack_messages: 50,
    amount_paid,
    payment_method,
    sender_number,
    reference_code,
    notes,
    status: 'pending',
  });

  if (error) {
    showToast('تعذر إرسال طلب الشحن: ' + error.message);
    return;
  }

  closeModal('topupModal');
  document.getElementById('topupForm').reset();
  showToast('تم إرسال طلب الشحن بنجاح! سيتم مراجعته واعتماد الرصيد فوراً.');
  await loadTopupHistory();
}

// ============================================================================
// USAGE & TOP-UP HISTORY
// ============================================================================

async function loadUsageHistory() {
  if (!STATE.user) return;
  const { data } = await sb
    .from('credit_usage_logs')
    .select('*')
    .eq('user_id', STATE.user.id)
    .order('created_at', { ascending: false })
    .limit(15);

  const tbody = document.getElementById('usageHistoryBody');
  if (!data || data.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" style="color:var(--text-muted);">لا توجد عمليات إرسال بعد.</td></tr>';
    return;
  }

  tbody.innerHTML = data
    .map(
      (row) => `
      <tr>
        <td>
          <div style="font-weight:700;color:var(--navy);">${escapeHtml(row.browser_label || 'المتصفح')}</div>
          <div style="font-size:0.78rem;color:var(--text-muted);">${escapeHtml(row.sender_number || '-')}</div>
        </td>
        <td style="color:var(--crimson);font-weight:800;">-${row.amount}</td>
        <td style="color:var(--emerald);font-weight:800;">${row.balance_after}</td>
        <td style="font-size:0.8rem;color:var(--text-secondary);">${new Date(row.created_at).toLocaleString('ar-EG')}</td>
      </tr>
    `
    )
    .join('');
}

async function loadTopupHistory() {
  if (!STATE.user) return;
  const { data } = await sb
    .from('topup_requests')
    .select('*')
    .eq('user_id', STATE.user.id)
    .order('created_at', { ascending: false })
    .limit(15);

  const tbody = document.getElementById('topupHistoryBody');
  if (!data || data.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" style="color:var(--text-muted);">لا توجد طلبات شحن بعد.</td></tr>';
    return;
  }

  tbody.innerHTML = data
    .map(
      (r) => `
      <tr>
        <td><span class="tier-badge tier-${r.requested_tier}">${TIER_LABELS[r.requested_tier]} (+${r.pack_messages})</span></td>
        <td>${r.amount_paid} &bull; ${r.payment_method === 'vodafone_cash' ? 'فودافون كاش' : 'إنستاباي'}</td>
        <td style="font-family:monospace;">${escapeHtml(r.reference_code)}</td>
        <td><span class="status-badge status-${r.status}">${TOPUP_STATUS_LABELS[r.status] || r.status}</span></td>
      </tr>
    `
    )
    .join('');
}
