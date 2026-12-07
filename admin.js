/**
 * موقع العروض — Admin Command Center Logic
 */

const CFG = window.APP_CONFIG;
const sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);

const ADMIN_STATE = {
  session: null,
  users: [],
  offers: [],
};

const TIER_LABELS = { basic: 'عادي', plus: 'بلس', premium: 'بريميوم' };
const ORDER_STATUS_LABELS = {
  pending: 'جديد',
  processing: 'قيد التنفيذ',
  completed: 'مكتمل',
  cancelled: 'ملغي',
};
const IP_STATUS_LABELS = {
  clean: 'سليم',
  warning: 'إنذار أول',
  banned: 'محظور',
};

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 3600);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

document.addEventListener('DOMContentLoaded', async () => {
  const { data } = await sb.auth.getSession();
  if (data?.session) {
    await verifyAndBootAdmin(data.session);
  }
});

async function handleAdminLogin(e) {
  e.preventDefault();
  const email = document.getElementById('adminEmail').value.trim();
  const password = document.getElementById('adminPassword').value;
  const errEl = document.getElementById('adminGateError');
  errEl.classList.add('hidden');

  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  if (error || !data?.session) {
    errEl.textContent = 'فشل تسجيل الدخول: ' + (error?.message || 'بيانات غير صحيحة');
    errEl.classList.remove('hidden');
    return;
  }
  await verifyAndBootAdmin(data.session);
}

async function verifyAndBootAdmin(session) {
  const errEl = document.getElementById('adminGateError');
  const { data: profile, error } = await sb
    .from('profiles')
    .select('id, is_admin, email')
    .eq('id', session.user.id)
    .single();

  if (error || !profile?.is_admin) {
    errEl.textContent = 'هذا الحساب لا يملك صلاحية الإدارة (is_admin = true).';
    errEl.classList.remove('hidden');
    return;
  }

  ADMIN_STATE.session = session;
  document.getElementById('adminLoginGate').classList.add('hidden');
  document.getElementById('adminDashboard').classList.remove('hidden');
  document.getElementById('adminLogoutBtn').classList.remove('hidden');

  await refreshAllAdminData();
}

async function adminLogout() {
  await sb.auth.signOut();
  location.reload();
}

function switchAdminTab(tabId, btn) {
  document.querySelectorAll('.admin-tab-panel').forEach((p) => p.classList.add('hidden'));
  document.getElementById(tabId).classList.remove('hidden');
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
}

async function refreshAllAdminData() {
  await Promise.all([
    loadAdminOffers(),
    loadAdminOrders(),
    loadAdminTopups(),
    loadAdminUsers(),
    loadAdminIpSecurity(),
  ]);
}

// ============================================================================
// 1. OFFERS MANAGER + SUPABASE STORAGE UPLOAD (offers-media)
// ============================================================================

async function loadAdminOffers() {
  const { data } = await sb.from('offers').select('*').order('sort_order', { ascending: true }).order('created_at', { ascending: false });
  ADMIN_STATE.offers = data || [];
  const tbody = document.getElementById('adminOffersBody');

  if (ADMIN_STATE.offers.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6">لا توجد عروض مسجلة.</td></tr>';
    return;
  }

  tbody.innerHTML = ADMIN_STATE.offers
    .map(
      (o) => `
      <tr>
        <td style="font-weight:700;color:var(--navy);">${escapeHtml(o.title)}</td>
        <td>${escapeHtml(o.category)}</td>
        <td><strong style="color:var(--emerald);">${o.offer_price}</strong> <span style="text-decoration:line-through;color:var(--text-muted);font-size:0.8rem;">${o.original_price}</span></td>
        <td><span class="tier-badge tier-${o.required_tier}">${TIER_LABELS[o.required_tier]}</span></td>
        <td><span class="status-badge ${o.is_active ? 'status-approved' : 'status-cancelled'}">${o.is_active ? 'مفعّل' : 'مخفي'}</span></td>
        <td style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="btn btn-outline btn-sm" onclick="editOffer('${o.id}')">تعديل</button>
          <button class="btn btn-outline btn-sm" onclick="toggleOfferActive('${o.id}', ${!o.is_active})">${o.is_active ? 'إخفاء' : 'تفعيل'}</button>
          <button class="btn btn-danger-outline btn-sm" onclick="deleteOffer('${o.id}')">حذف</button>
        </td>
      </tr>
    `
    )
    .join('');
}

async function saveOffer(e) {
  e.preventDefault();
  const id = document.getElementById('editOfferId').value;
  let imageUrl = document.getElementById('offerImageUrl').value.trim() || null;

  const fileInput = document.getElementById('offerImageFile');
  if (fileInput.files && fileInput.files[0]) {
    const file = fileInput.files[0];
    const ext = (file.name.split('.').pop() || 'png').toLowerCase();
    const path = `offers/${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const { error: uploadErr } = await sb.storage.from('offers-media').upload(path, file, { upsert: true });
    if (uploadErr) {
      showToast('فشل رفع الصورة: ' + uploadErr.message);
      return;
    }
    const { data: urlData } = sb.storage.from('offers-media').getPublicUrl(path);
    imageUrl = urlData?.publicUrl || imageUrl;
  }

  const payload = {
    title: document.getElementById('offerTitle').value.trim(),
    category: document.getElementById('offerCategory').value,
    description: document.getElementById('offerDesc').value.trim(),
    original_price: parseFloat(document.getElementById('offerOrigPrice').value),
    offer_price: parseFloat(document.getElementById('offerNewPrice').value),
    required_tier: document.getElementById('offerRequiredTier').value,
    badge_text: document.getElementById('offerBadgeText').value.trim() || null,
    image_url: imageUrl,
  };

  let error;
  if (id) {
    ({ error } = await sb.from('offers').update(payload).eq('id', id));
  } else {
    ({ error } = await sb.from('offers').insert(payload));
  }

  if (error) {
    showToast('تعذر حفظ العرض: ' + error.message);
    return;
  }
  showToast(id ? 'تم تحديث العرض بنجاح' : 'تمت إضافة العرض بنجاح');
  resetOfferForm();
  await loadAdminOffers();
}

function editOffer(id) {
  const o = ADMIN_STATE.offers.find((item) => item.id === id);
  if (!o) return;
  document.getElementById('offerFormTitle').textContent = 'تعديل العرض';
  document.getElementById('editOfferId').value = o.id;
  document.getElementById('offerTitle').value = o.title;
  document.getElementById('offerCategory').value = o.category;
  document.getElementById('offerDesc').value = o.description;
  document.getElementById('offerOrigPrice').value = o.original_price;
  document.getElementById('offerNewPrice').value = o.offer_price;
  document.getElementById('offerRequiredTier').value = o.required_tier;
  document.getElementById('offerBadgeText').value = o.badge_text || '';
  document.getElementById('offerImageUrl').value = o.image_url || '';
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function resetOfferForm() {
  document.getElementById('offerFormTitle').textContent = 'إضافة عرض جديد';
  document.getElementById('editOfferId').value = '';
  document.getElementById('adminOfferForm').reset();
}

async function toggleOfferActive(id, nextState) {
  await sb.from('offers').update({ is_active: nextState }).eq('id', id);
  await loadAdminOffers();
}

async function deleteOffer(id) {
  if (!confirm('هل تريد حذف هذا العرض نهائياً؟')) return;
  const { error } = await sb.from('offers').delete().eq('id', id);
  if (error) {
    showToast('تعذر الحذف (ربما يرتبط بطلبات حالية، يمكنك إخفاؤه بدلاً من ذلك)');
    return;
  }
  showToast('تم حذف العرض');
  await loadAdminOffers();
}

// ============================================================================
// 2. ORDERS MANAGER
// ============================================================================

async function loadAdminOrders() {
  const { data } = await sb
    .from('offer_orders')
    .select('*, offers(title)')
    .order('created_at', { ascending: false })
    .limit(100);

  const tbody = document.getElementById('adminOrdersBody');
  if (!data || data.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7">لا توجد طلبات عروض بعد.</td></tr>';
    return;
  }

  tbody.innerHTML = data
    .map(
      (ord) => `
      <tr>
        <td style="font-weight:700;color:var(--navy);">${escapeHtml(ord.offers?.title || 'عرض')}</td>
        <td>${escapeHtml(ord.customer_name)}</td>
        <td>${escapeHtml(ord.customer_phone)}</td>
        <td style="color:var(--emerald);font-weight:800;">${ord.price_at_order}</td>
        <td style="font-size:0.84rem;color:var(--text-secondary);">${escapeHtml(ord.notes || '-')}</td>
        <td><span class="status-badge status-${ord.status}">${ORDER_STATUS_LABELS[ord.status] || ord.status}</span></td>
        <td>
          <select class="form-control" style="padding:5px 8px;font-size:0.82rem;" onchange="updateOrderStatus('${ord.id}', this.value)">
            <option value="pending" ${ord.status === 'pending' ? 'selected' : ''}>جديد</option>
            <option value="processing" ${ord.status === 'processing' ? 'selected' : ''}>قيد التنفيذ</option>
            <option value="completed" ${ord.status === 'completed' ? 'selected' : ''}>مكتمل</option>
            <option value="cancelled" ${ord.status === 'cancelled' ? 'selected' : ''}>ملغي</option>
          </select>
        </td>
      </tr>
    `
    )
    .join('');
}

async function updateOrderStatus(orderId, status) {
  await sb.from('offer_orders').update({ status }).eq('id', orderId);
  showToast('تم تحديث حالة الطلب');
  await loadAdminOrders();
}

// ============================================================================
// 3. TOP-UPS & CREDITS MANAGER
// ============================================================================

async function loadAdminTopups() {
  const { data } = await sb
    .from('topup_requests')
    .select('*, profiles!topup_requests_user_id_fkey(email, full_name)')
    .order('created_at', { ascending: false })
    .limit(100);

  const tbody = document.getElementById('adminTopupsBody');
  if (!data || data.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6">لا توجد طلبات شحن حالياً.</td></tr>';
    return;
  }

  tbody.innerHTML = data
    .map(
      (r) => `
      <tr>
        <td>
          <div style="font-weight:700;color:var(--navy);">${escapeHtml(r.profiles?.full_name || 'مستخدم')}</div>
          <div style="font-size:0.78rem;color:var(--text-muted);">${escapeHtml(r.profiles?.email || r.user_id)}</div>
        </td>
        <td><span class="tier-badge tier-${r.requested_tier}">${TIER_LABELS[r.requested_tier]} (+${r.pack_messages})</span></td>
        <td>${r.amount_paid} &bull; ${r.payment_method === 'vodafone_cash' ? 'فودافون كاش' : 'إنستاباي'}</td>
        <td>
          <div>${escapeHtml(r.sender_number)}</div>
          <div style="font-family:monospace;font-size:0.8rem;color:var(--navy);">${escapeHtml(r.reference_code)}</div>
        </td>
        <td><span class="status-badge status-${r.status}">${r.status === 'pending' ? 'قيد المراجعة' : r.status === 'approved' ? 'تم الشحن' : 'مرفوض'}</span></td>
        <td>
          ${
            r.status === 'pending'
              ? `
                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                  <button class="btn btn-emerald btn-sm" onclick="approveTopup('${r.id}', ${r.pack_messages})">اعتماد (+${r.pack_messages})</button>
                  <button class="btn btn-danger-outline btn-sm" onclick="rejectTopup('${r.id}')">رفض</button>
                </div>
              `
              : `<span style="color:var(--text-muted);font-size:0.82rem;">تمت المراجعة</span>`
          }
        </td>
      </tr>
    `
    )
    .join('');
}

async function approveTopup(requestId, defaultCredits) {
  const customInput = prompt(`أدخل عدد الرسائل المراد إضافتها (الافتراضي ${defaultCredits}):`, String(defaultCredits));
  if (customInput === null) return;
  const credits = parseInt(customInput, 10) || defaultCredits;

  const { data, error } = await sb.rpc('approve_topup_request', {
    p_request_id: requestId,
    p_custom_credits: credits,
  });

  if (error || !data?.ok) {
    showToast('تعذر اعتماد الطلب: ' + (error?.message || data?.message || 'خطأ'));
    return;
  }
  showToast(`تم الشحن (+${data.added_credits} رسالة) وترقية الباقة إلى ${TIER_LABELS[data.new_tier]}`);
  await Promise.all([loadAdminTopups(), loadAdminUsers()]);
}

async function rejectTopup(requestId) {
  const note = prompt('سبب الرفض (اختياري):', '') || null;
  const { data, error } = await sb.rpc('reject_topup_request', {
    p_request_id: requestId,
    p_admin_note: note,
  });
  if (error || !data?.ok) {
    showToast('تعذر رفض الطلب');
    return;
  }
  showToast('تم رفض طلب الشحن');
  await loadAdminTopups();
}

async function loadAdminUsers() {
  const { data } = await sb.from('profiles').select('*').order('created_at', { ascending: false }).limit(150);
  ADMIN_STATE.users = data || [];
  renderAdminUsers();
}

function renderAdminUsers() {
  const q = (document.getElementById('userSearchInput').value || '').trim().toLowerCase();
  const tbody = document.getElementById('adminUsersBody');

  const list = ADMIN_STATE.users.filter(
    (u) => !q || (u.email || '').toLowerCase().includes(q) || (u.full_name || '').toLowerCase().includes(q)
  );

  if (list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4">لا يوجد مستخدمون مطابقون.</td></tr>';
    return;
  }

  tbody.innerHTML = list
    .map(
      (u) => `
      <tr>
        <td>
          <div style="font-weight:700;color:var(--navy);">${escapeHtml(u.full_name || 'بدون اسم')} ${u.is_banned ? '<span class="status-badge status-banned">محظور</span>' : ''}</div>
          <div style="font-size:0.78rem;color:var(--text-muted);">${escapeHtml(u.email || u.id)}</div>
        </td>
        <td><span class="tier-badge tier-${u.tier}">${TIER_LABELS[u.tier]}</span></td>
        <td style="font-weight:800;color:var(--emerald);">${u.message_balance} رسالة</td>
        <td>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
            <input id="delta_${u.id}" type="number" class="form-control" style="width:90px;padding:5px 8px;" placeholder="+50 / -10" />
            <select id="tier_${u.id}" class="form-control" style="width:110px;padding:5px 8px;">
              <option value="basic" ${u.tier === 'basic' ? 'selected' : ''}>عادي</option>
              <option value="plus" ${u.tier === 'plus' ? 'selected' : ''}>بلس</option>
              <option value="premium" ${u.tier === 'premium' ? 'selected' : ''}>بريميوم</option>
            </select>
            <button class="btn btn-primary btn-sm" onclick="adjustUserCredits('${u.id}')">تطبيق</button>
          </div>
        </td>
      </tr>
    `
    )
    .join('');
}

async function adjustUserCredits(userId) {
  const delta = parseInt(document.getElementById(`delta_${userId}`).value || '0', 10);
  const tier = document.getElementById(`tier_${userId}`).value;

  const { data, error } = await sb.rpc('admin_adjust_user_credits', {
    p_user_id: userId,
    p_delta: Number.isFinite(delta) ? delta : 0,
    p_new_tier: tier,
  });

  if (error || !data?.ok) {
    showToast('تعذر تعديل الرصيد');
    return;
  }
  showToast(`تم التحديث! الرصيد الجديد: ${data.new_balance}`);
  await loadAdminUsers();
}

// ============================================================================
// 4. IP SECURITY & BAN CONTROL
// ============================================================================

async function loadAdminIpSecurity() {
  const [{ data: ips }, { data: logs }] = await Promise.all([
    sb.from('ip_security_status').select('*').order('updated_at', { ascending: false }).limit(100),
    sb.from('ip_access_logs').select('*').order('created_at', { ascending: false }).limit(50),
  ]);

  const ipBody = document.getElementById('adminIpStatusBody');
  if (!ips || ips.length === 0) {
    ipBody.innerHTML = '<tr><td colspan="6">لا توجد سجلات IP بعد.</td></tr>';
  } else {
    ipBody.innerHTML = ips
      .map(
        (row) => `
        <tr>
          <td style="font-family:monospace;font-weight:700;">${escapeHtml(row.ip_address)}</td>
          <td><span class="status-badge status-${row.status}">${IP_STATUS_LABELS[row.status] || row.status}</span></td>
          <td style="font-weight:800;">${row.warnings_count}</td>
          <td>${Array.isArray(row.linked_user_ids) ? row.linked_user_ids.length : 0}</td>
          <td style="font-size:0.84rem;color:var(--text-secondary);">${escapeHtml(row.last_violation_reason || '-')}</td>
          <td>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button class="btn btn-emerald btn-sm" onclick="adminIpAction('${escapeHtml(row.ip_address)}', 'unban')">فك الحظر يدوياً</button>
              <button class="btn btn-danger-outline btn-sm" onclick="adminIpAction('${escapeHtml(row.ip_address)}', 'manual_ban')">حظر يدوي</button>
              <button class="btn btn-outline btn-sm" onclick="adminIpAction('${escapeHtml(row.ip_address)}', 'reset_warnings')">تصفير الإنذارات</button>
            </div>
          </td>
        </tr>
      `
      )
      .join('');
  }

  const logsBody = document.getElementById('adminIpLogsBody');
  if (!logs || logs.length === 0) {
    logsBody.innerHTML = '<tr><td colspan="4">لا توجد أحداث مسجلة بعد.</td></tr>';
  } else {
    logsBody.innerHTML = logs
      .map(
        (l) => `
        <tr>
          <td style="font-family:monospace;">${escapeHtml(l.ip_address)}</td>
          <td>${escapeHtml(l.action)}</td>
          <td style="font-family:monospace;font-size:0.78rem;">${escapeHtml(l.user_id || '-')}</td>
          <td style="font-size:0.82rem;color:var(--text-secondary);">${new Date(l.created_at).toLocaleString('ar-EG')}</td>
        </tr>
      `
      )
      .join('');
  }
}

async function adminIpAction(ipAddress, action) {
  const res = await fetch(`${CFG.WORKER_URL.replace(/\/$/, '')}/api/admin/ip-action`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ADMIN_STATE.session.access_token}`,
    },
    body: JSON.stringify({ ip_address: ipAddress, action }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    showToast('تعذر تنفيذ إجراء الـ IP: ' + (data.message || data.error || res.status));
    return;
  }
  showToast('تم تنفيذ الإجراء الأمني بنجاح');
  await Promise.all([loadAdminIpSecurity(), loadAdminUsers()]);
}
