require('dotenv').config();
const express = require('express');
const cors = require('cors');
const pino = require('pino');
const { createClient } = require('@supabase/supabase-js');
const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
} = require('@whiskeysockets/baileys');
const { useSupabaseAuthState } = require('./supabaseAuthState');

const PORT = Number(process.env.PORT || 7860);
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY environment variables.');
}

const supabase = createClient(SUPABASE_URL || '', SUPABASE_SERVICE_ROLE_KEY || '', {
  auth: { persistSession: false, autoRefreshToken: false },
});

const logger = pino({ level: 'silent' });
const app = express();

app.use(
  cors({
    origin: process.env.ALLOWED_ORIGIN || '*',
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  })
);
app.use(express.json({ limit: '5mb' }));

// In-memory runtime state keyed by `${userId}:${sessionToken}`
const sessions = new Map();

function sessionKey(userId, sessionToken) {
  return `${userId}:${sessionToken}`;
}

function resolveSpintax(text) {
  if (!text) return '';
  let result = String(text);
  const regex = /\{([^{}]+)\}/g;
  while (regex.test(result)) {
    result = result.replace(regex, (_, group) => {
      const choices = group.split('|');
      return choices[Math.floor(Math.random() * choices.length)] || '';
    });
  }
  return result;
}

function cleanPhone(raw) {
  return String(raw || '').replace(/[^\d]/g, '');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function authenticate(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
      return res.status(401).json({ ok: false, error: 'UNAUTHORIZED', message: 'يرجى تسجيل الدخول' });
    }

    const { data: userData, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !userData?.user) {
      return res.status(401).json({ ok: false, error: 'INVALID_TOKEN', message: 'انتهت صلاحية الجلسة' });
    }

    const { data: profile } = await supabase
      .from('profiles')
      .select('id, tier, message_balance, is_banned, ban_reason')
      .eq('id', userData.user.id)
      .single();

    if (!profile) {
      return res.status(404).json({ ok: false, error: 'PROFILE_NOT_FOUND' });
    }
    if (profile.is_banned) {
      return res.status(403).json({
        ok: false,
        error: 'ACCOUNT_BANNED',
        message: 'الحساب محظور. تواصل مع المالك عبر تيليجرام @Reegwv',
      });
    }

    req.user = userData.user;
    req.profile = profile;
    next();
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'AUTH_ERROR', message: err.message });
  }
}

async function ensureSocket(userId, sessionToken, { phoneNumber = null, browserLabel = 'متصفح الويب' } = {}) {
  const key = sessionKey(userId, sessionToken);
  let entry = sessions.get(key);

  if (entry?.sock && entry.status === 'connected') {
    return entry;
  }

  // Close stale socket if re-initializing
  if (entry?.sock) {
    try {
      entry.sock.end(undefined);
    } catch {}
  }

  const { state, saveCreds } = await useSupabaseAuthState(supabase, userId, sessionToken);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger,
    printQRInTerminal: false,
    browser: ['Mawqie Alorood', 'Chrome', '120.0.0'],
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    generateHighQualityLinkPreview: false,
  });

  entry = {
    sock,
    userId,
    sessionToken,
    phoneNumber: phoneNumber || entry?.phoneNumber || null,
    browserLabel,
    status: state.creds?.registered ? 'pairing' : 'disconnected',
    pairingCode: null,
    campaign: entry?.campaign || {
      running: false,
      paused: false,
      stopRequested: false,
      sent: 0,
      failed: 0,
      remaining: 0,
      logs: [],
    },
  };
  sessions.set(key, entry);

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;

    if (connection === 'open') {
      entry.status = 'connected';
      entry.pairingCode = null;
      const connectedPhone = cleanPhone(sock.user?.id?.split(':')[0] || entry.phoneNumber || '');
      if (connectedPhone) entry.phoneNumber = connectedPhone;

      await supabase.from('wa_sessions').upsert(
        {
          user_id: userId,
          session_token: sessionToken,
          phone_number: entry.phoneNumber,
          status: 'connected',
          pairing_code: null,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id,session_token' }
      );

      if (entry.phoneNumber) {
        await supabase.from('user_sessions').upsert(
          {
            user_id: userId,
            session_token: sessionToken,
            browser_label: entry.browserLabel,
            sender_number: entry.phoneNumber,
            is_active: true,
            last_seen_at: new Date().toISOString(),
          },
          { onConflict: 'user_id,session_token' }
        );
      }
    } else if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;
      const isBanned = statusCode === 401 || statusCode === 403 || statusCode === 405;

      if (isLoggedOut || isBanned) {
        entry.status = isBanned ? 'banned_by_wa' : 'disconnected';
        entry.pairingCode = null;
        await supabase
          .from('wa_sessions')
          .update({
            status: entry.status,
            pairing_code: null,
            creds: isLoggedOut ? {} : undefined,
            keys: isLoggedOut ? {} : undefined,
          })
          .eq('user_id', userId)
          .eq('session_token', sessionToken);
      } else {
        entry.status = 'pairing';
        setTimeout(() => {
          const current = sessions.get(key);
          if (current && current.status !== 'disconnected' && current.status !== 'banned_by_wa') {
            ensureSocket(userId, sessionToken, {
              phoneNumber: current.phoneNumber,
              browserLabel: current.browserLabel,
            }).catch(() => {});
          }
        }, 3000);
      }
    }
  });

  return entry;
}

// ============================================================================
// ROUTES
// ============================================================================

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'baileys-server', port: PORT });
});

app.post('/api/wa/pair', authenticate, async (req, res) => {
  try {
    const sessionToken = String(req.body.session_token || '').trim();
    const phone = cleanPhone(req.body.phone_number);
    const browserLabel = String(req.body.browser_label || 'متصفح الويب').trim().slice(0, 80);

    if (!sessionToken || phone.length < 10) {
      return res.status(400).json({
        ok: false,
        message: 'يرجى إدخال رقم واتساب صحيح مع رمز الدولة (مثال: 2010xxxxxxxx)',
      });
    }

    // Non-premium users are limited to 1 active WhatsApp browser session
    if (req.profile.tier !== 'premium') {
      for (const [k, s] of sessions.entries()) {
        if (s.userId === req.user.id && s.sessionToken !== sessionToken) {
          try {
            s.sock?.end(undefined);
          } catch {}
          sessions.delete(k);
        }
      }
      await supabase
        .from('user_sessions')
        .update({ is_active: false })
        .eq('user_id', req.user.id)
        .neq('session_token', sessionToken);
    }

    const entry = await ensureSocket(req.user.id, sessionToken, {
      phoneNumber: phone,
      browserLabel,
    });

    if (entry.sock.authState.creds.registered) {
      entry.status = 'connected';
      return res.json({
        ok: true,
        status: 'connected',
        pairing_code: null,
        phone_number: entry.phoneNumber,
        message: 'هذا الرقم متصل بالفعل.',
      });
    }

    // Wait briefly for socket handshake readiness before requesting pairing code
    await sleep(1500);
    const code = await entry.sock.requestPairingCode(phone);
    entry.status = 'pairing';
    entry.pairingCode = code;
    entry.phoneNumber = phone;

    await supabase.from('wa_sessions').upsert(
      {
        user_id: req.user.id,
        session_token: sessionToken,
        phone_number: phone,
        status: 'pairing',
        pairing_code: code,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id,session_token' }
    );

    return res.json({
      ok: true,
      status: 'pairing',
      pairing_code: code,
      phone_number: phone,
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      message: 'تعذر استخراج كود الربط: ' + (err?.message || 'خطأ غير متوقع'),
    });
  }
});

app.get('/api/wa/status', authenticate, async (req, res) => {
  const sessionToken = String(req.query.session_token || '').trim();
  if (!sessionToken) {
    return res.status(400).json({ ok: false, message: 'session_token مطلوب' });
  }

  const key = sessionKey(req.user.id, sessionToken);
  const entry = sessions.get(key);

  const { data: dbRow } = await supabase
    .from('wa_sessions')
    .select('status, phone_number, pairing_code')
    .eq('user_id', req.user.id)
    .eq('session_token', sessionToken)
    .maybeSingle();

  return res.json({
    ok: true,
    status: entry?.status || dbRow?.status || 'disconnected',
    phone_number: entry?.phoneNumber || dbRow?.phone_number || null,
    pairing_code: entry?.pairingCode || dbRow?.pairing_code || null,
    message_balance: req.profile.message_balance,
    campaign: entry?.campaign || {
      running: false,
      paused: false,
      sent: 0,
      failed: 0,
      remaining: 0,
      logs: [],
    },
  });
});

app.post('/api/wa/disconnect', authenticate, async (req, res) => {
  const sessionToken = String(req.body.session_token || '').trim();
  if (!sessionToken) {
    return res.status(400).json({ ok: false, message: 'session_token مطلوب' });
  }

  const key = sessionKey(req.user.id, sessionToken);
  const entry = sessions.get(key);
  if (entry) {
    if (entry.campaign) {
      entry.campaign.stopRequested = true;
      entry.campaign.running = false;
    }
    try {
      await entry.sock?.logout();
    } catch {}
    try {
      entry.sock?.end(undefined);
    } catch {}
    sessions.delete(key);
  }

  await supabase
    .from('wa_sessions')
    .update({
      status: 'disconnected',
      pairing_code: null,
      phone_number: null,
      creds: {},
      keys: {},
    })
    .eq('user_id', req.user.id)
    .eq('session_token', sessionToken);

  await supabase
    .from('user_sessions')
    .update({ is_active: false })
    .eq('user_id', req.user.id)
    .eq('session_token', sessionToken);

  return res.json({ ok: true, status: 'disconnected' });
});

app.post('/api/wa/campaign/start', authenticate, async (req, res) => {
  const sessionToken = String(req.body.session_token || '').trim();
  const messageTemplate = String(req.body.message || '').trim();
  const imageUrl = String(req.body.image_url || '').trim() || null;
  const recipients = Array.isArray(req.body.recipients)
    ? req.body.recipients.map(cleanPhone).filter((n) => n.length >= 10)
    : [];
  const delayMs = Math.max(1000, Math.min(60000, Number(req.body.delay_ms || 4000)));

  if (!sessionToken || recipients.length === 0 || (!messageTemplate && !imageUrl)) {
    return res.status(400).json({ ok: false, message: 'تأكد من إدخال الرسالة وقائمة الأرقام' });
  }

  if (req.profile.message_balance <= 0) {
    return res.status(400).json({
      ok: false,
      error: 'INSUFFICIENT_BALANCE',
      message: 'انتهى الرصيد (0 رسالة). يرجى الشحن أولاً.',
    });
  }

  const key = sessionKey(req.user.id, sessionToken);
  const entry = sessions.get(key);
  if (!entry || entry.status !== 'connected' || !entry.sock) {
    return res.status(400).json({ ok: false, message: 'يرجى ربط رقم الواتساب أولاً قبل بدء الحملة' });
  }

  if (entry.campaign?.running && entry.campaign?.paused) {
    entry.campaign.paused = false;
    return res.json({ ok: true, resumed: true });
  }

  if (entry.campaign?.running) {
    return res.status(409).json({ ok: false, message: 'توجد حملة قيد التشغيل حالياً على هذا المتصفح' });
  }

  const campaign = {
    running: true,
    paused: false,
    stopRequested: false,
    sent: 0,
    failed: 0,
    remaining: recipients.length,
    logs: [],
  };
  entry.campaign = campaign;

  const pushLog = (number, status, detail) => {
    campaign.logs.unshift({
      number,
      status,
      detail,
      time: new Date().toLocaleTimeString('ar-EG'),
    });
    if (campaign.logs.length > 100) campaign.logs.pop();
  };

  // Run campaign asynchronously in background
  (async () => {
    for (let i = 0; i < recipients.length; i++) {
      if (campaign.stopRequested || entry.status !== 'connected') {
        pushLog('النظام', 'stopped', 'تم إيقاف الحملة');
        break;
      }

      while (campaign.paused && !campaign.stopRequested) {
        await sleep(500);
      }
      if (campaign.stopRequested) break;

      const targetNumber = recipients[i];

      // Check shared balance before each send
      const { data: latestProfile } = await supabase
        .from('profiles')
        .select('message_balance, is_banned')
        .eq('id', req.user.id)
        .single();

      if (!latestProfile || latestProfile.is_banned || latestProfile.message_balance <= 0) {
        pushLog(targetNumber, 'halted', 'انتهى الرصيد المشترك — تم إيقاف الإرسال تلقائياً');
        campaign.stopRequested = true;
        break;
      }

      const jid = `${targetNumber}@s.whatsapp.net`;
      const text = resolveSpintax(messageTemplate);

      try {
        if (imageUrl) {
          await entry.sock.sendMessage(jid, {
            image: { url: imageUrl },
            caption: text || undefined,
          });
        } else {
          await entry.sock.sendMessage(jid, { text });
        }

        // Atomic credit deduction on successful send
        const { data: deductRes } = await supabase.rpc('deduct_message_credit', {
          p_user_id: req.user.id,
          p_amount: 1,
          p_session_token: sessionToken,
        });

        if (!deductRes?.ok) {
          pushLog(targetNumber, 'halted', deductRes?.message || 'انتهى الرصيد');
          campaign.stopRequested = true;
          break;
        }

        campaign.sent += 1;
        pushLog(targetNumber, 'sent', `تم الإرسال (المتبقي بالرصيد: ${deductRes.new_balance})`);

        if (deductRes.new_balance <= 0) {
          pushLog('النظام', 'halted', 'وصل الرصيد إلى 0 — تم إيقاف الحملة تلقائياً');
          campaign.stopRequested = true;
          break;
        }
      } catch (sendErr) {
        campaign.failed += 1;
        pushLog(targetNumber, 'failed', sendErr?.message || 'فشل الإرسال');
      } finally {
        campaign.remaining = Math.max(0, recipients.length - (i + 1));
      }

      if (i < recipients.length - 1 && !campaign.stopRequested) {
        await sleep(delayMs);
      }
    }

    campaign.running = false;
    campaign.paused = false;
  })();

  return res.json({ ok: true, started: true, total: recipients.length });
});

app.post('/api/wa/campaign/stop', authenticate, async (req, res) => {
  const sessionToken = String(req.body.session_token || '').trim();
  const action = req.body.action === 'pause' ? 'pause' : 'stop';
  const key = sessionKey(req.user.id, sessionToken);
  const entry = sessions.get(key);

  if (!entry?.campaign) {
    return res.json({ ok: true });
  }

  if (action === 'pause') {
    entry.campaign.paused = !entry.campaign.paused;
    return res.json({ ok: true, paused: entry.campaign.paused });
  }

  entry.campaign.stopRequested = true;
  entry.campaign.running = false;
  entry.campaign.paused = false;
  return res.json({ ok: true, stopped: true });
});

app.listen(PORT, () => {
  console.log(`Baileys Cloud Server running on port ${PORT}`);
});
