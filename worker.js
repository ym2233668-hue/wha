/**
 * موقع العروض — Cloudflare Worker
 * Handles:
 *  - CF-Connecting-IP extraction & 2-strike same-IP multi-account detection
 *  - Free trial anti-farming enforcement (50 credits once per IP & account)
 *  - Multi-browser / multi-number session registration for Premium shared wallet
 *  - Atomic credit deduction via PostgreSQL RPC
 *  - Admin IP unban / manual ban / reset warnings actions
 */

const TELEGRAM_SUPPORT = '@Reegwv';

function corsHeaders(env, request) {
  const origin = request.headers.get('Origin') || '*';
  const allowed = env.ALLOWED_ORIGIN && env.ALLOWED_ORIGIN !== '*' ? env.ALLOWED_ORIGIN : origin;
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Session-Token, X-Browser-Fingerprint',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function jsonResponse(data, status = 200, env = {}, request = null) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    ...(request ? corsHeaders(env, request) : { 'Access-Control-Allow-Origin': '*' }),
  };
  return new Response(JSON.stringify(data), { status, headers });
}

function getClientIp(request) {
  return (
    request.headers.get('CF-Connecting-IP') ||
    (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim() ||
    '127.0.0.1'
  );
}

async function supabaseAdmin(env, path, options = {}) {
  const url = `${env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: options.prefer || 'return=representation',
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { ok: res.ok, status: res.status, data: body };
}

async function supabaseRpc(env, fnName, params = {}) {
  const url = `${env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/rpc/${fnName}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(params),
  });
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

async function authenticateUser(request, env) {
  const authHeader = request.headers.get('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  const res = await fetch(`${env.SUPABASE_URL.replace(/\/$/, '')}/auth/v1/user`, {
    headers: {
      apikey: env.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${token}`,
    },
  });
  if (!res.ok) return null;
  return res.json();
}

async function getProfile(env, userId) {
  const res = await supabaseAdmin(env, `profiles?id=eq.${encodeURIComponent(userId)}&select=*`);
  if (!res.ok || !Array.isArray(res.data) || res.data.length === 0) return null;
  return res.data[0];
}

async function logIpEvent(env, { ip, userId = null, fingerprint = null, action, userAgent = null, details = {} }) {
  await supabaseAdmin(env, 'ip_access_logs', {
    method: 'POST',
    prefer: 'return=minimal',
    body: JSON.stringify({
      ip_address: ip,
      user_id: userId,
      fingerprint,
      action,
      user_agent: userAgent,
      details,
    }),
  });
}

async function getOrCreateIpStatus(env, ip) {
  const existing = await supabaseAdmin(env, `ip_security_status?ip_address=eq.${encodeURIComponent(ip)}&select=*`);
  if (existing.ok && Array.isArray(existing.data) && existing.data.length > 0) {
    return existing.data[0];
  }
  const created = await supabaseAdmin(env, 'ip_security_status', {
    method: 'POST',
    body: JSON.stringify({
      ip_address: ip,
      status: 'clean',
      warnings_count: 0,
      is_banned: false,
      linked_user_ids: [],
      free_trial_claimed: false,
    }),
  });
  if (created.ok && Array.isArray(created.data) && created.data.length > 0) {
    return created.data[0];
  }
  // Handle race condition on insert
  const retry = await supabaseAdmin(env, `ip_security_status?ip_address=eq.${encodeURIComponent(ip)}&select=*`);
  return retry.data?.[0] || null;
}

async function banAccountsByIds(env, userIds, reason) {
  if (!Array.isArray(userIds) || userIds.length === 0) return;
  const idList = userIds.map((id) => `"${id}"`).join(',');
  // Never auto-ban admin accounts during testing/operations
  await supabaseAdmin(env, `profiles?id=in.(${idList})&is_admin=eq.false`, {
    method: 'PATCH',
    prefer: 'return=minimal',
    body: JSON.stringify({
      is_banned: true,
      ban_reason: reason,
    }),
  });
}

async function unbanAccountsByIds(env, userIds) {
  if (!Array.isArray(userIds) || userIds.length === 0) return;
  const idList = userIds.map((id) => `"${id}"`).join(',');
  await supabaseAdmin(env, `profiles?id=in.(${idList})`, {
    method: 'PATCH',
    prefer: 'return=minimal',
    body: JSON.stringify({
      is_banned: false,
      ban_reason: null,
    }),
  });
}

// ============================================================================
// ROUTE HANDLERS
// ============================================================================

async function handleSecurityCheck(request, env, user, ip) {
  const body = await request.json().catch(() => ({}));
  const fingerprint = body.fingerprint || request.headers.get('X-Browser-Fingerprint') || null;
  const userAgent = request.headers.get('User-Agent') || '';

  let profile = await getProfile(env, user.id);
  if (!profile) {
    return jsonResponse({ ok: false, error: 'PROFILE_NOT_FOUND' }, 404, env, request);
  }

  let ipStatus = await getOrCreateIpStatus(env, ip);

  // 1. Already banned (either IP or Profile)
  if (ipStatus.is_banned || profile.is_banned) {
    await logIpEvent(env, {
      ip,
      userId: user.id,
      fingerprint,
      action: 'blocked_banned_access',
      userAgent,
      details: { ip_banned: ipStatus.is_banned, profile_banned: profile.is_banned },
    });
    return jsonResponse(
      {
        ok: false,
        status: 'banned',
        is_banned: true,
        warnings_count: ipStatus.warnings_count,
        telegram: TELEGRAM_SUPPORT,
        reason: ipStatus.last_violation_reason || profile.ban_reason || 'تعدد الحسابات من نفس عنوان IP',
        message: `تم حظر هذا الـ IP / الحساب بسبب مخالفة سياسة تعدد الحسابات من نفس الـ IP. فك الحظر يتم يدوياً فقط عبر التواصل مع المالك على تيليجرام ${TELEGRAM_SUPPORT}.`,
      },
      403,
      env,
      request
    );
  }

  // 2. Check linked_user_ids on this IP
  const linkedIds = Array.isArray(ipStatus.linked_user_ids) ? ipStatus.linked_user_ids : [];
  const isSameAccount = linkedIds.includes(user.id);

  let securityOutcome = {
    status: ipStatus.status,
    warnings_count: ipStatus.warnings_count,
    is_banned: false,
    message: null,
  };

  if (!isSameAccount) {
    const updatedLinked = [...linkedIds, user.id];

    if (linkedIds.length === 0) {
      // First account on this IP — clean
      await supabaseAdmin(env, `ip_security_status?ip_address=eq.${encodeURIComponent(ip)}`, {
        method: 'PATCH',
        prefer: 'return=minimal',
        body: JSON.stringify({
          linked_user_ids: updatedLinked,
          status: 'clean',
        }),
      });
      await logIpEvent(env, {
        ip,
        userId: user.id,
        fingerprint,
        action: 'first_account_linked',
        userAgent,
      });
    } else if (!profile.is_admin) {
      // Another distinct non-admin account on the SAME IP -> 2-Strike Escalation!
      if (ipStatus.warnings_count === 0) {
        // 1st Offense -> Warning
        const reason = 'تم رصد استخدام أكثر من حساب من نفس عنوان IP';
        await supabaseAdmin(env, `ip_security_status?ip_address=eq.${encodeURIComponent(ip)}`, {
          method: 'PATCH',
          prefer: 'return=minimal',
          body: JSON.stringify({
            linked_user_ids: updatedLinked,
            warnings_count: 1,
            status: 'warning',
            last_violation_reason: reason,
          }),
        });
        await logIpEvent(env, {
          ip,
          userId: user.id,
          fingerprint,
          action: 'multi_account_warning_strike_1',
          userAgent,
          details: { previous_accounts: linkedIds.length },
        });
        securityOutcome = {
          status: 'warning',
          warnings_count: 1,
          is_banned: false,
          message:
            'تحذير أمني (الإنذار الأول): يُمنع إنشاء أو استخدام أكثر من حساب من نفس عنوان الـ IP. تكرار المخالفة سيؤدي إلى حظر فوري ودائم.',
        };
      } else {
        // 2nd Offense -> Immediate Ban
        const reason = 'تكرار مخالفة إنشاء/استخدام أكثر من حساب من نفس عنوان IP (الإنذار الثاني)';
        await supabaseAdmin(env, `ip_security_status?ip_address=eq.${encodeURIComponent(ip)}`, {
          method: 'PATCH',
          prefer: 'return=minimal',
          body: JSON.stringify({
            linked_user_ids: updatedLinked,
            warnings_count: ipStatus.warnings_count + 1,
            status: 'banned',
            is_banned: true,
            banned_at: new Date().toISOString(),
            last_violation_reason: reason,
          }),
        });
        await banAccountsByIds(env, updatedLinked, reason);
        await logIpEvent(env, {
          ip,
          userId: user.id,
          fingerprint,
          action: 'multi_account_banned_strike_2',
          userAgent,
          details: { total_accounts_on_ip: updatedLinked.length },
        });
        return jsonResponse(
          {
            ok: false,
            status: 'banned',
            is_banned: true,
            warnings_count: ipStatus.warnings_count + 1,
            telegram: TELEGRAM_SUPPORT,
            reason,
            message: `تم حظر حسابك وعنوان الـ IP نهائياً بسبب تكرار مخالفة تعدد الحسابات. فك الحظر يتم يدوياً فقط عبر التواصل مع المالك على تيليجرام ${TELEGRAM_SUPPORT}.`,
          },
          403,
          env,
          request
        );
      }
    }
  } else {
    await logIpEvent(env, {
      ip,
      userId: user.id,
      fingerprint,
      action: 'same_account_access',
      userAgent,
      details: { tier: profile.tier },
    });
  }

  // 3. Claim 50 free starter credits if eligible (first account on IP & not yet claimed)
  let trialGranted = false;
  if (!profile.free_trial_claimed && !ipStatus.free_trial_claimed && securityOutcome.status !== 'banned') {
    const trialRes = await supabaseRpc(env, 'claim_free_trial', {
      p_user_id: user.id,
      p_ip_address: ip,
    });
    if (trialRes.ok && trialRes.data?.granted) {
      trialGranted = true;
      profile = await getProfile(env, user.id);
    }
  }

  return jsonResponse(
    {
      ok: true,
      ip,
      profile: {
        id: profile.id,
        email: profile.email,
        full_name: profile.full_name,
        phone: profile.phone,
        tier: profile.tier,
        message_balance: profile.message_balance,
        free_trial_claimed: profile.free_trial_claimed,
        is_admin: profile.is_admin,
        is_banned: profile.is_banned,
      },
      security: securityOutcome,
      trial_granted: trialGranted,
      telegram: TELEGRAM_SUPPORT,
    },
    200,
    env,
    request
  );
}

async function handleSessionRegister(request, env, user, ip) {
  const body = await request.json().catch(() => ({}));
  const sessionToken = String(body.session_token || '').trim();
  const senderNumber = String(body.sender_number || '').trim();
  const browserLabel = String(body.browser_label || 'متصفح الويب').trim().slice(0, 80);

  if (!sessionToken || !senderNumber) {
    return jsonResponse(
      { ok: false, error: 'MISSING_FIELDS', message: 'يرجى إدخال رقم الإرسال ومعرّف الجلسة' },
      400,
      env,
      request
    );
  }

  const profile = await getProfile(env, user.id);
  const ipStatus = await getOrCreateIpStatus(env, ip);
  if (!profile || profile.is_banned || ipStatus?.is_banned) {
    return jsonResponse(
      { ok: false, status: 'banned', is_banned: true, telegram: TELEGRAM_SUPPORT },
      403,
      env,
      request
    );
  }

  // Non-premium accounts are limited to 1 active primary browser session
  if (profile.tier !== 'premium') {
    const existingSessions = await supabaseAdmin(
      env,
      `user_sessions?user_id=eq.${encodeURIComponent(user.id)}&is_active=eq.true&select=session_token,sender_number`
    );
    const otherActive = (existingSessions.data || []).filter((s) => s.session_token !== sessionToken);
    if (otherActive.length > 0 && body.strict_multi_browser) {
      return jsonResponse(
        {
          ok: false,
          error: 'PREMIUM_REQUIRED',
          message: 'ميزة تعدد المتصفحات والأرقام على رصيد واحد متاحة لباقة بريميوم فقط.',
        },
        403,
        env,
        request
      );
    }
    // Keep only 1 primary session active for basic/plus
    if (otherActive.length > 0) {
      await supabaseAdmin(
        env,
        `user_sessions?user_id=eq.${encodeURIComponent(user.id)}&session_token=neq.${encodeURIComponent(sessionToken)}`,
        {
          method: 'PATCH',
          prefer: 'return=minimal',
          body: JSON.stringify({ is_active: false }),
        }
      );
    }
  }

  const upsertRes = await supabaseAdmin(env, 'user_sessions?on_conflict=user_id,session_token', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify({
      user_id: user.id,
      session_token: sessionToken,
      browser_label: browserLabel,
      sender_number: senderNumber,
      ip_address: ip,
      is_active: true,
      last_seen_at: new Date().toISOString(),
    }),
  });

  if (!upsertRes.ok) {
    return jsonResponse({ ok: false, error: 'SESSION_SAVE_FAILED', details: upsertRes.data }, 500, env, request);
  }

  return jsonResponse({ ok: true, session: upsertRes.data?.[0] || null, tier: profile.tier }, 200, env, request);
}

async function handleSessionsList(request, env, user) {
  const res = await supabaseAdmin(
    env,
    `user_sessions?user_id=eq.${encodeURIComponent(user.id)}&is_active=eq.true&order=last_seen_at.desc&select=*`
  );
  return jsonResponse({ ok: true, sessions: res.data || [] }, 200, env, request);
}

async function handleSessionRemove(request, env, user) {
  const body = await request.json().catch(() => ({}));
  const sessionToken = String(body.session_token || '').trim();
  if (!sessionToken) {
    return jsonResponse({ ok: false, error: 'MISSING_SESSION_TOKEN' }, 400, env, request);
  }
  await supabaseAdmin(
    env,
    `user_sessions?user_id=eq.${encodeURIComponent(user.id)}&session_token=eq.${encodeURIComponent(sessionToken)}`,
    { method: 'DELETE', prefer: 'return=minimal' }
  );
  return jsonResponse({ ok: true }, 200, env, request);
}

async function handleDeductCredit(request, env, user, ip) {
  const body = await request.json().catch(() => ({}));
  const amount = Number.isInteger(body.amount) ? body.amount : parseInt(body.amount || '1', 10);
  const sessionToken = body.session_token || request.headers.get('X-Session-Token') || null;

  const ipStatus = await getOrCreateIpStatus(env, ip);
  if (ipStatus?.is_banned) {
    return jsonResponse(
      { ok: false, error: 'IP_BANNED', is_banned: true, telegram: TELEGRAM_SUPPORT },
      403,
      env,
      request
    );
  }

  const rpcRes = await supabaseRpc(env, 'deduct_message_credit', {
    p_user_id: user.id,
    p_amount: Number.isFinite(amount) && amount > 0 ? amount : 1,
    p_session_token: sessionToken,
  });

  if (!rpcRes.ok) {
    return jsonResponse({ ok: false, error: 'RPC_ERROR', details: rpcRes.data }, 500, env, request);
  }

  const status = rpcRes.data?.ok ? 200 : 400;
  return jsonResponse(rpcRes.data, status, env, request);
}

async function handleAdminIpAction(request, env, user, ip) {
  const profile = await getProfile(env, user.id);
  if (!profile || !profile.is_admin) {
    return jsonResponse({ ok: false, error: 'FORBIDDEN', message: 'صلاحية الإدارة مطلوبة' }, 403, env, request);
  }

  const body = await request.json().catch(() => ({}));
  const targetIp = String(body.ip_address || '').trim();
  const action = String(body.action || '').trim();

  if (!targetIp || !['unban', 'manual_ban', 'reset_warnings'].includes(action)) {
    return jsonResponse({ ok: false, error: 'INVALID_PARAMS' }, 400, env, request);
  }

  const targetStatus = await getOrCreateIpStatus(env, targetIp);
  const linkedIds = Array.isArray(targetStatus?.linked_user_ids) ? targetStatus.linked_user_ids : [];

  if (action === 'unban') {
    await supabaseAdmin(env, `ip_security_status?ip_address=eq.${encodeURIComponent(targetIp)}`, {
      method: 'PATCH',
      prefer: 'return=minimal',
      body: JSON.stringify({
        is_banned: false,
        status: 'clean',
        warnings_count: 0,
        last_violation_reason: null,
        unbanned_at: new Date().toISOString(),
      }),
    });
    await unbanAccountsByIds(env, linkedIds);
  } else if (action === 'manual_ban') {
    const reason = String(body.reason || 'حظر يدوي من قبل الإدارة');
    await supabaseAdmin(env, `ip_security_status?ip_address=eq.${encodeURIComponent(targetIp)}`, {
      method: 'PATCH',
      prefer: 'return=minimal',
      body: JSON.stringify({
        is_banned: true,
        status: 'banned',
        banned_at: new Date().toISOString(),
        last_violation_reason: reason,
      }),
    });
    await banAccountsByIds(env, linkedIds, reason);
  } else if (action === 'reset_warnings') {
    await supabaseAdmin(env, `ip_security_status?ip_address=eq.${encodeURIComponent(targetIp)}`, {
      method: 'PATCH',
      prefer: 'return=minimal',
      body: JSON.stringify({
        warnings_count: 0,
        status: targetStatus?.is_banned ? 'banned' : 'clean',
        last_violation_reason: null,
      }),
    });
  }

  await logIpEvent(env, {
    ip,
    userId: user.id,
    action: `admin_${action}`,
    details: { target_ip: targetIp, affected_users: linkedIds.length },
  });

  return jsonResponse({ ok: true, target_ip: targetIp, action }, 200, env, request);
}

// ============================================================================
// WORKER ENTRYPOINT
// ============================================================================

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(env, request) });
    }

    try {
      const url = new URL(request.url);
      const ip = getClientIp(request);

      // Public health check
      if (url.pathname === '/api/health' && request.method === 'GET') {
        return jsonResponse(
          {
            ok: true,
            service: 'offers-platform-worker',
            ip,
            env_configured: Boolean(env.SUPABASE_URL && env.SUPABASE_ANON_KEY && env.SUPABASE_SERVICE_ROLE_KEY),
          },
          200,
          env,
          request
        );
      }

      if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY || !env.SUPABASE_SERVICE_ROLE_KEY) {
        return jsonResponse(
          {
            ok: false,
            error: 'MISSING_WORKER_ENV',
            message: 'يرجى إضافة SUPABASE_URL و SUPABASE_ANON_KEY و SUPABASE_SERVICE_ROLE_KEY في إعدادات Cloudflare Worker (Variables & Secrets).',
          },
          500,
          env,
          request
        );
      }

      // All other /api/* routes require authenticated Supabase user
      const user = await authenticateUser(request, env);
      if (!user) {
        return jsonResponse({ ok: false, error: 'UNAUTHORIZED', message: 'يرجى تسجيل الدخول أولاً' }, 401, env, request);
      }

      if (url.pathname === '/api/security/check' && request.method === 'POST') {
        return await handleSecurityCheck(request, env, user, ip);
      }
      if (url.pathname === '/api/sessions/register' && request.method === 'POST') {
        return await handleSessionRegister(request, env, user, ip);
      }
      if (url.pathname === '/api/sessions/list' && request.method === 'GET') {
        return await handleSessionsList(request, env, user);
      }
      if (url.pathname === '/api/sessions/remove' && request.method === 'POST') {
        return await handleSessionRemove(request, env, user);
      }
      if (url.pathname === '/api/credits/deduct' && request.method === 'POST') {
        return await handleDeductCredit(request, env, user, ip);
      }
      if (url.pathname === '/api/admin/ip-action' && request.method === 'POST') {
        return await handleAdminIpAction(request, env, user, ip);
      }

      return jsonResponse({ ok: false, error: 'NOT_FOUND' }, 404, env, request);
    } catch (err) {
      return jsonResponse(
        { ok: false, error: 'INTERNAL_ERROR', message: err?.message || 'حدث خطأ غير متوقع' },
        500,
        env,
        request
      );
    }
  },
};
