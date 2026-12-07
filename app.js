/**
 * موقع العروض — Shared Wallet, IP Security & WhatsApp Pairing / Campaign Console
 */

const CFG = window.APP_CONFIG;
const sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);

const STATE = {
  user: null,
  accessToken: null,
  profile: null,
  authMode: 'login',
  isBanned: false,
  realtimeChannel: null,
  pollTimer: null,
  waPollTimer: null,
  zeroModalShown: false,
  waStatus: 'disconnected',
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

const WA_STATUS_META = {
  connected: { text: 'متصل ✅', cls: 'status-approved' },
  pairing: { text: 'في انتظار الربط', cls: 'status-warning' },
  disconnected: { text: 'غير متصل', cls: 'status-cancelled' },
  banned_by_wa: { text: 'محظور من واتساب', cls: 'status-banned' },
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
  try {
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
  } catch (err) {
    return { ok: false, status: 0, data: { message: err?.message || 'تعذر الاتصال بالخادم' } };
  }
}

async function baileysFetch(path, options = {}) {
  try {
    const base = (CFG.BAILEYS_SERVER_URL || '').replace(/\/$/, '');
    if (!base || base.includes('YOUR_HF_SPACE')) {
      return {
        ok: false,
        status: 0,
        data: { message: 'يرجى ضبط BAILEYS_SERVER_URL في ملف config.js أولاً.' },
      };
    }
    const headers = {
      'Content-Type': 'application/json',
      ...(STATE.accessToken ? { Authorization: `Bearer ${STATE.accessToken}` } : {}),
      ...(options.headers || {}),
    };
    const res = await fetch(`${base}${path}`, { ...options, headers });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, data: { message: err?.message || 'تعذر الاتصال بخادم الواتساب' } };
  }
}

// ============================================================================
// INITIALIZATION & AUTH
// ============================================================================

document.addEventListener('DOMContentLoaded', async () => {
  document.getElementById('vfNumberHint').textContent = CFG.PAYMENT_INFO.vodafone_cash;
  document.getElementById('ipAddressHint').textContent = CFG.PAYMENT_INFO.instapay;
  document.getElementById('waBrowserLabel').value = detectBrowserLabel();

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

  const { data: fastProfile } = await sb.from('profiles').select('*').eq('id', session.user.id).maybeSingle();
  if (fastProfile) {
    STATE.profile = fastProfile;
    updateAuthUI();
    if (fastProfile.is_banned) {
      STATE.isBanned = true;
      showBanLockScreen(fastProfile.ban_reason);
      return;
    }
  }

  await runWorkerSecurityCheck();
  if (!STATE.isBanned) {
    await Promise.all([loadSessions(), loadUsageHistory(), loadTopupHistory(), refreshWaStatus()]);
    subscribeRealtimeBalance();
    startWaStatusPolling();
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
  if (STATE.waPollTimer) {
    clearInterval(STATE.waPollTimer);
    STATE.waPollTimer = null;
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

  const navPill = document.getElementById('navWalletPill');
  document.getElementById('navBalanceCount').textContent = balance;
  const navTier = document.getElementById('navTierBadge');
  navTier.textContent = tierText;
  navTier.className = `tier-badge tier-${tier}`;

  navPill.classList.remove('low-balance', 'zero-balance');
  if (balance === 0) navPill.classList.add('zero-balance');
  else if (balance <= 5) navPill.classList.add('low-balance');

  document.getElementById('trackerBalanceText').textContent = balance;
  document.getElementById('statLiveBalance').textContent = balance;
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
  const startBtn = document.getElementById('startCampaignBtn');

  if (balance <= 0) {
    fill.classList.add('zero');
    lowBadge.classList.add('hidden');
    zeroBadge.classList.remove('hidden');
    zeroBanner.classList.remove('hidden');
    if (startBtn) startBtn.disabled = true;
    if (!STATE.zeroModalShown) {
      STATE.zeroModalShown = true;
      openModal('zeroBalanceModal');
    }
  } else if (balance <= 5) {
    fill.classList.add('low');
    lowBadge.classList.remove('hidden');
    zeroBadge.classList.add('hidden');
    zeroBanner.classList.add('hidden');
    if (startBtn) startBtn.disabled = false;
    STATE.zeroModalShown = false;
  } else {
    lowBadge.classList.add('hidden');
    zeroBadge.classList.add('hidden');
    zeroBanner.classList.add('hidden');
    if (startBtn) startBtn.disabled = false;
    STATE.zeroModalShown = false;
  }

  updateRecipientsCounter();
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

  if (STATE.pollTimer) clearInterval(STATE.pollTimer);
  STATE.pollTimer = setInterval(async () => {
    if (!STATE.user || STATE.isBanned) return;
    const { data } = await sb.from('profiles').select('*').eq('id', STATE.user.id).maybeSingle();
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
// WHATSAPP PAIRING & MULTI-BROWSER SESSIONS
// ============================================================================

function extractPairingCode(data) {
  return data?.pairing_code || data?.pairingCode || data?.code || null;
}

function extractPhoneNumber(data) {
  return data?.phone_number || data?.phone || null;
}

function normalizeWaStatus(rawStatus, pairingCode) {
  if (rawStatus === 'connected') return 'connected';
  if (rawStatus === 'banned_by_wa') return 'banned_by_wa';
  if (pairingCode || rawStatus === 'pairing' || rawStatus === 'connecting') return 'pairing';
  return 'disconnected';
}

async function handleRequestPairingCode() {
  if (STATE.isBanned) return;
  const phone = document.getElementById('waPhoneInput').value.trim();
  const browserLabel = document.getElementById('waBrowserLabel').value.trim() || detectBrowserLabel();

  if (!phone || phone.replace(/[^\d]/g, '').length < 10) {
    showToast('يرجى إدخال رقم الواتساب مع رمز الدولة (مثال: 2010xxxxxxxx)');
    return;
  }

  const btn = document.getElementById('requestPairBtn');
  btn.disabled = true;
  btn.textContent = 'جاري استخراج الكود...';

  const res = await baileysFetch('/api/wa/pair', {
    method: 'POST',
    body: JSON.stringify({
      session_token: STATE.sessionToken,
      phone_number: phone,
      phone,
      browser_label: browserLabel,
    }),
  });

  btn.disabled = false;
  btn.textContent = 'استخراج كود الربط (Pairing Code)';

  if (!res.ok) {
    showToast(res.data?.message || res.data?.error || 'تعذر استخراج كود الربط');
    return;
  }

  const code = extractPairingCode(res.data);
  const phoneNum = extractPhoneNumber(res.data) || phone.replace(/[^\d]/g, '');
  const uiStatus = normalizeWaStatus(res.data.status, code);

  updateWaStatusUI(uiStatus, code, phoneNum);
  if (code) {
    showToast('تم استخراج كود الربط! أدخله في تطبيق واتساب الآن.');
  } else if (uiStatus === 'connected') {
    showToast('الرقم متصل بالفعل!');
    await loadSessions();
  }
}

function copyPairingCode() {
  const code = document.getElementById('pairingCodeDigits').textContent.trim();
  if (!code || code === '---- ----') return;
  navigator.clipboard.writeText(code).then(() => showToast('تم نسخ كود الربط'));
}

async function handleDisconnectWa() {
  if (STATE.isBanned) return;
  const res = await baileysFetch('/api/wa/disconnect', {
    method: 'POST',
    body: JSON.stringify({ session_token: STATE.sessionToken }),
  });

  if (!res.ok) {
    showToast(res.data?.message || res.data?.error || 'تعذر فصل الجلسة');
    return;
  }

  updateWaStatusUI('disconnected', null, null);
  document.getElementById('waPhoneInput').value = '';
  showToast('تم فصل رقم الواتساب، يمكنك ربط رقم جديد الآن');
  await loadSessions();
}

function updateWaStatusUI(status, pairingCode, phoneNumber) {
  const code = pairingCode || null;
  const normalizedStatus = normalizeWaStatus(status, code);
  STATE.waStatus = normalizedStatus;

  const meta = WA_STATUS_META[STATE.waStatus] || WA_STATUS_META.disconnected;
  const badge = document.getElementById('waStatusBadge');
  badge.textContent = phoneNumber && STATE.waStatus === 'connected' ? `${meta.text} (${phoneNumber})` : meta.text;
  badge.className = `status-badge ${meta.cls}`;

  const codeBox = document.getElementById('pairingCodeBox');
  if (code && STATE.waStatus !== 'connected') {
    document.getElementById('pairingCodeDigits').textContent = code;
    codeBox.classList.remove('hidden');
  } else {
    codeBox.classList.add('hidden');
  }
}

async function refreshWaStatus() {
  if (!STATE.user || STATE.isBanned) return;
  const res = await baileysFetch(`/api/wa/status?session_token=${encodeURIComponent(STATE.sessionToken)}`, {
    method: 'GET',
  });
  if (!res.ok) return;

  const prevStatus = STATE.waStatus;
  const code = extractPairingCode(res.data);
  const phoneNum = extractPhoneNumber(res.data);
  const uiStatus = normalizeWaStatus(res.data.status, code);

  updateWaStatusUI(uiStatus, code, phoneNum);
  if (prevStatus !== 'connected' && uiStatus === 'connected') {
    loadSessions();
  }

  if (res.data.campaign) {
    renderCampaignState(res.data.campaign);
  }
}

function startWaStatusPolling() {
  if (STATE.waPollTimer) clearInterval(STATE.waPollTimer);
  STATE.waPollTimer = setInterval(refreshWaStatus, 3500);
}

async function loadSessions() {
  if (!STATE.user) return;
  const res = await workerFetch('/api/sessions/list', { method: 'GET' });
  const container = document.getElementById('sessionsList');
  const sessions = res.data?.sessions || [];

  if (sessions.length === 0) {
    container.innerHTML = '<p style="color:var(--text-muted);font-size:0.9rem;">لا توجد جلسات متصلة بعد.</p>';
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
            <div style="font-size:0.84rem;color:var(--text-secondary);">رقم الواتساب: <strong dir="ltr">${escapeHtml(s.sender_number)}</strong></div>
          </div>
          <button class="btn btn-danger-outline btn-sm" onclick="removeSession('${escapeHtml(s.session_token)}')">فصل</button>
        </div>
      `;
    })
    .join('');
}

async function removeSession(sessionToken) {
  if (sessionToken === STATE.sessionToken) {
    await handleDisconnectWa();
    return;
  }
  await workerFetch('/api/sessions/remove', {
    method: 'POST',
    body: JSON.stringify({ session_token: sessionToken }),
  });
  showToast('تم فصل الجلسة');
  await loadSessions();
}

// ============================================================================
// CAMPAIGN BUILDER & LIVE EXECUTION
// ============================================================================

function parseRecipients() {
  const raw = document.getElementById('campaignRecipients').value || '';
  return raw
    .split(/[\n,;]+/)
    .map((n) => n.replace(/[^\d]/g, ''))
    .filter((n) => n.length >= 10);
}

function updateRecipientsCounter() {
  const list = parseRecipients();
  document.getElementById('recipientsCountBadge').textContent = `${list.length} رقم صالح`;
  const balance = Number(STATE.profile?.message_balance || 0);
  document.getElementById('recipientsBalanceWarn').classList.toggle('hidden', list.length <= balance || list.length === 0);
}

async function handleCampaignImageUpload(e) {
  const file = e.target.files?.[0];
  if (!file || !STATE.user) return;
  const ext = (file.name.split('.').pop() || 'png').toLowerCase();
  const path = `campaigns/${STATE.user.id}/${Date.now()}.${ext}`;

  showToast('جاري رفع الصورة...');
  const { error } = await sb.storage.from('offers-media').upload(path, file, { upsert: true });
  if (error) {
    showToast('تعذر رفع الصورة: ' + error.message);
    return;
  }
  const { data } = sb.storage.from('offers-media').getPublicUrl(path);
  if (data?.publicUrl) {
    document.getElementById('campaignImageUrl').value = data.publicUrl;
    showToast('تم رفع الصورة بنجاح');
  }
}

async function handleStartCampaign() {
  if (STATE.isBanned) return;
  if (!STATE.profile || STATE.profile.message_balance <= 0) {
    openModal('zeroBalanceModal');
    return;
  }

  const message = document.getElementById('campaignMessage').value.trim();
  const imageUrl = document.getElementById('campaignImageUrl').value.trim() || null;
  const recipients = parseRecipients();
  const delaySec = Math.max(1, parseInt(document.getElementById('campaignDelaySec').value || '4', 10));

  if (recipients.length === 0 || (!message && !imageUrl)) {
    showToast('يرجى إدخال نص الرسالة (أو صورة) وقائمة أرقام صحيحة');
    return;
  }

  const res = await baileysFetch('/api/wa/campaign/start', {
    method: 'POST',
    body: JSON.stringify({
      session_token: STATE.sessionToken,
      message,
      image_url: imageUrl,
      recipients,
      delay_ms: delaySec * 1000,
    }),
  });

  if (!res.ok) {
    if (res.data?.error === 'INSUFFICIENT_BALANCE') {
      openModal('zeroBalanceModal');
    } else {
      showToast(res.data?.message || 'تعذر بدء الحملة');
    }
    return;
  }

  showToast('بدأت الحملة بنجاح!');
  await refreshWaStatus();
}

async function handleStopCampaign(action) {
  const res = await baileysFetch('/api/wa/campaign/stop', {
    method: 'POST',
    body: JSON.stringify({
      session_token: STATE.sessionToken,
      action,
    }),
  });
  if (res.ok) {
    showToast(action === 'pause' ? (res.data?.paused ? 'تم إيقاف الحملة مؤقتاً' : 'تم استئناف الحملة') : 'تم إيقاف الحملة');
    await refreshWaStatus();
  }
}

function renderCampaignState(c) {
  document.getElementById('statSent').textContent = c.sent || 0;
  document.getElementById('statFailed').textContent = c.failed || 0;
  document.getElementById('statRemaining').textContent = c.remaining || 0;

  const pauseBtn = document.getElementById('pauseCampaignBtn');
  if (pauseBtn) {
    pauseBtn.textContent = c.paused ? 'استئناف' : 'إيقاف مؤقت';
  }

  const feed = document.getElementById('campaignLogFeed');
  const logs = c.logs || [];
  if (logs.length === 0) {
    feed.innerHTML = '<div style="color:var(--text-muted);font-size:0.86rem;">في انتظار بدء الحملة...</div>';
    return;
  }

  feed.innerHTML = logs
    .map(
      (item) => `
      <div class="log-entry ${escapeHtml(item.status)}">
        <div>
          <strong dir="ltr" style="color:var(--navy);">${escapeHtml(item.number)}</strong>
          <span style="color:var(--text-secondary);margin-right:8px;">${escapeHtml(item.detail)}</span>
        </div>
        <span style="font-size:0.76rem;color:var(--text-muted);white-space:nowrap;">${escapeHtml(item.time)}</span>
      </div>
    `
    )
    .join('');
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
          <div style="font-size:0.78rem;color:var(--text-muted);" dir="ltr">${escapeHtml(row.sender_number || '-')}</div>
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
