const express = require('express');
const pino = require('pino');
const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');
const { createClient } = require('@supabase/supabase-js');
const { useSupabaseAuthState } = require('./supabaseAuthState');

const app = express();
app.use(express.json({ limit: '10mb' }));

// ضبط CORS بشكل كامل لـ https://wha-bpc.pages.dev وأي Origin آخر
app.use((req, res, next) => {
  const origin = req.headers.origin || '*';
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-Session-Token, X-Browser-Fingerprint'
  );
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Vary', 'Origin');

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY / SUPABASE_ANON_KEY');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const sockets = new Map();
const pairingCodes = new Map();
const pairingPhones = new Map();
const statuses = new Map();
const campaigns = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizePhoneDigits(rawPhone) {
  let digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 11 && digits.startsWith('01')) {
    digits = `20${digits.slice(1)}`;
  }
  return digits;
}

function formatPhoneToJid(phone) {
  const digits = normalizePhoneDigits(phone);
  if (!digits || digits.length < 8) return null;
  return `${digits}@s.whatsapp.net`;
}

function getDefaultCampaign(total = 0) {
  return {
    running: false,
    paused: false,
    sent: 0,
    failed: 0,
    remaining: total,
    logs: [],
  };
}

function pushCampaignLog(sessionKey, number, status, detail) {
  const camp = campaigns.get(sessionKey) || getDefaultCampaign(0);
  const time = new Date().toLocaleTimeString('ar-EG', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  camp.logs.unshift({ number, status, detail, time });
  if (camp.logs.length > 60) camp.logs.length = 60;
  campaigns.set(sessionKey, camp);
}

function waitForSocketReady(sock, timeoutMs = 6000) {
  return new Promise((resolve) => {
    if (sock?.user) return resolve(true);
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(Boolean(sock?.ws?.isOpen));
      }
    }, timeoutMs);

    sock.ev.on('connection.update', (update) => {
      if (settled) return;
      if (update.connection === 'open' || update.qr || update.isNewLogin) {
        settled = true;
        clearTimeout(timer);
        resolve(true);
      } else if (update.connection === 'close') {
        settled = true;
        clearTimeout(timer);
        resolve(false);
      }
    });
  });
}

async function getOrCreateSocket(sessionKey, phoneForPairing = null, forceFreshPairing = false) {
  const cleanPhone = phoneForPairing ? normalizePhoneDigits(phoneForPairing) : null;

  if (sockets.has(sessionKey) && !forceFreshPairing) {
    return sockets.get(sessionKey);
  }

  if (sockets.has(sessionKey) && forceFreshPairing) {
    const oldSock = sockets.get(sessionKey);
    sockets.delete(sessionKey);
    try {
      oldSock.ev.removeAllListeners?.('connection.update');
      oldSock.end?.(new Error('New pairing requested'));
    } catch (_) {}
    await sleep(500);
  }

  pairingCodes.delete(sessionKey);
  if (cleanPhone) {
    pairingPhones.set(sessionKey, cleanPhone);
  }

  const { state, saveCreds } = await useSupabaseAuthState(supabase, sessionKey);
  const { version } = await fetchLatestBaileysVersion();

  statuses.set(sessionKey, state.creds.registered ? 'connected' : 'connecting');

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    auth: state,
    printQRInTerminal: false,
    browser: ['Mac OS', 'Chrome', '14.4.1'],
  });

  sockets.set(sessionKey, sock);
  sock.ev.on('creds.update', saveCreds);

  let pairingInProgress = Boolean(cleanPhone && !state.creds.registered);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;
    const statusCode = lastDisconnect?.error?.output?.statusCode;

    if (connection === 'open') {
      pairingInProgress = false;
      statuses.set(sessionKey, 'connected');
      pairingCodes.delete(sessionKey);
    } else if (connection === 'close') {
      console.log(`[WA CLOSE] session=${sessionKey} code=${statusCode} pairing=${pairingInProgress}`);

      if (sockets.get(sessionKey) === sock) {
        sockets.delete(sessionKey);
      }

      if (statusCode === DisconnectReason.loggedOut) {
        pairingInProgress = false;
        statuses.set(sessionKey, 'disconnected');
        pairingCodes.delete(sessionKey);
        await supabase.from('wa_sessions').delete().like('session_key', `${sessionKey}:%`);
        return;
      }

      if (!pairingInProgress) {
        statuses.set(sessionKey, 'reconnecting');
        setTimeout(() => {
          if (!sockets.has(sessionKey)) {
            getOrCreateSocket(sessionKey).catch((e) =>
              console.error('[WA RECONNECT ERROR]:', e.message)
            );
          }
        }, 3000);
      } else {
        statuses.set(sessionKey, 'disconnected');
      }
    }
  });

  if (cleanPhone && !state.creds.registered) {
    statuses.set(sessionKey, 'pairing');
    await waitForSocketReady(sock, 5000);
    await sleep(1000);

    if (sockets.get(sessionKey) === sock) {
      const code = await sock.requestPairingCode(cleanPhone);
      pairingCodes.set(sessionKey, code);
      console.log(`[WA PAIR CODE GENERATED] session=${sessionKey} phone=${cleanPhone} code=${code}`);
    }
  }

  return sock;
}

// فحص صحة السيرفر
app.get('/', (req, res) => {
  res.json({ ok: true, service: 'baileys-server', status: 'online' });
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, uptime: process.uptime() });
});

// حالة الاتصال وكود الربط وحالة الحملة
app.get('/api/wa/status', async (req, res) => {
  try {
    const sessionToken =
      req.query.session_token || req.headers['x-session-token'] || 'default';
    const sock = sockets.get(sessionToken);
    const isConnected = Boolean(sock?.user) || statuses.get(sessionToken) === 'connected';
    const code = pairingCodes.get(sessionToken) || null;
    const phone = sock?.user?.id
      ? sock.user.id.split(':')[0]
      : pairingPhones.get(sessionToken) || null;

    res.json({
      ok: true,
      connected: isConnected,
      status: isConnected ? 'connected' : statuses.get(sessionToken) || 'disconnected',
      pairingCode: code,
      pairing_code: code,
      phone,
      phone_number: phone,
      campaign: campaigns.get(sessionToken) || getDefaultCampaign(0),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// طلب كود الربط (Pairing Code)
app.post('/api/wa/pair', async (req, res) => {
  try {
    const body = req.body || {};
    const rawPhone =
      body.phone || body.phone_number || body.number || body.mobile || '';
    const sessionKey =
      body.session_token || req.headers['x-session-token'] || 'default';
    const cleanPhone = normalizePhoneDigits(rawPhone);

    if (!cleanPhone || cleanPhone.length < 8) {
      return res.status(400).json({ ok: false, error: 'رقم الهاتف غير صالح' });
    }

    await getOrCreateSocket(sessionKey, cleanPhone, true);
    const code = pairingCodes.get(sessionKey) || null;

    if (!code) {
      return res.status(200).json({
        ok: false,
        status: statuses.get(sessionKey) || 'disconnected',
        error: 'لم يظهر الكود لأن السوكيت أغلق أو واتساب رفض الطلب مؤقتاً، راجع Deploy Logs',
      });
    }

    res.json({
      ok: true,
      pairingCode: code,
      pairing_code: code,
      status: statuses.get(sessionKey) || 'pairing',
      phone: cleanPhone,
      phone_number: cleanPhone,
    });
  } catch (err) {
    console.error('[WA PAIR ERROR]:', err);
    res.status(200).json({
      ok: false,
      status: 'disconnected',
      error: err?.message || 'حدث خطأ أثناء توليد كود الربط',
    });
  }
});

// فصل الجلسة
app.post('/api/wa/disconnect', async (req, res) => {
  try {
    const body = req.body || {};
    const sessionKey =
      body.session_token || req.headers['x-session-token'] || 'default';

    const sock = sockets.get(sessionKey);
    sockets.delete(sessionKey);
    pairingCodes.delete(sessionKey);
    pairingPhones.delete(sessionKey);
    statuses.set(sessionKey, 'disconnected');

    if (sock) {
      try {
        await sock.logout?.();
      } catch (_) {
        try {
          sock.end?.();
        } catch (_) {}
      }
    }

    await supabase.from('wa_sessions').delete().like('session_key', `${sessionKey}:%`);
    res.json({ ok: true, status: 'disconnected' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// إرسال رسالة واحدة
app.post('/api/wa/send', async (req, res) => {
  try {
    const body = req.body || {};
    const rawPhone =
      body.phone || body.phone_number || body.number || body.mobile || '';
    const message = body.message;
    const sessionKey =
      body.session_token || req.headers['x-session-token'] || 'default';
    const jid = formatPhoneToJid(rawPhone);

    if (!jid || !message) {
      return res.status(400).json({ ok: false, error: 'الرقم والرسالة مطلوبان' });
    }

    const sock = await getOrCreateSocket(sessionKey);
    if (!sock?.user) {
      return res.status(400).json({ ok: false, error: 'رقم الواتساب غير متصل بعد' });
    }

    await sock.sendMessage(jid, { text: String(message) });
    res.json({ ok: true, phone: jid.split('@')[0], status: 'sent' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// بدء حملة من الواجهة
app.post('/api/wa/campaign/start', async (req, res) => {
  try {
    const body = req.body || {};
    const recipients = Array.isArray(body.recipients)
      ? body.recipients
      : Array.isArray(body.phones)
      ? body.phones
      : [];
    const message = String(body.message || '').trim();
    const imageUrl = body.image_url || null;
    const delayMs = Math.min(Math.max(Number(body.delay_ms ?? body.delayMs ?? 4000), 1000), 20000);
    const sessionKey =
      body.session_token || req.headers['x-session-token'] || 'default';

    if (!recipients.length || (!message && !imageUrl)) {
      return res.status(400).json({
        ok: false,
        error: 'قائمة الأرقام ونص الرسالة أو الصورة مطلوبة',
      });
    }

    const sock = await getOrCreateSocket(sessionKey);
    if (!sock?.user) {
      return res.status(400).json({
        ok: false,
        error: 'رقم الواتساب غير متصل بعد، اربط الرقم أولاً',
      });
    }

    const state = {
      running: true,
      paused: false,
      stopRequested: false,
      sent: 0,
      failed: 0,
      remaining: recipients.length,
      logs: [],
    };
    campaigns.set(sessionKey, state);

    (async () => {
      for (const rawPhone of recipients) {
        const current = campaigns.get(sessionKey);
        if (!current || current.stopRequested) break;

        while (current.paused && !current.stopRequested) {
          await sleep(600);
        }
        if (current.stopRequested) break;

        const jid = formatPhoneToJid(rawPhone);
        if (!jid) {
          current.failed += 1;
          current.remaining = Math.max(0, current.remaining - 1);
          pushCampaignLog(sessionKey, rawPhone, 'failed', 'رقم غير صالح');
          continue;
        }

        try {
          const content = imageUrl
            ? { image: { url: imageUrl }, caption: message || '' }
            : { text: message };
          await sock.sendMessage(jid, content);
          current.sent += 1;
          current.remaining = Math.max(0, current.remaining - 1);
          pushCampaignLog(sessionKey, jid.split('@')[0], 'sent', 'تم الإرسال بنجاح');
        } catch (err) {
          current.failed += 1;
          current.remaining = Math.max(0, current.remaining - 1);
          pushCampaignLog(sessionKey, jid.split('@')[0], 'failed', err.message || 'فشل الإرسال');
        }

        await sleep(delayMs);
      }

      const finalState = campaigns.get(sessionKey);
      if (finalState) {
        finalState.running = false;
        finalState.paused = false;
      }
    })();

    res.json({ ok: true, campaign: state });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// إيقاف مؤقت أو إنهاء الحملة
app.post('/api/wa/campaign/stop', async (req, res) => {
  try {
    const body = req.body || {};
    const sessionKey =
      body.session_token || req.headers['x-session-token'] || 'default';
    const action = body.action || 'stop';
    const current = campaigns.get(sessionKey);

    if (!current) {
      return res.json({ ok: true, paused: false });
    }

    if (action === 'pause') {
      current.paused = !current.paused;
      return res.json({ ok: true, paused: current.paused });
    }

    current.stopRequested = true;
    current.paused = false;
    current.running = false;
    res.json({ ok: true, paused: false, stopped: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// إرسال حملة لعدة أرقام (متوافق مع الطلبات المباشرة)
app.post('/api/wa/campaign', async (req, res) => {
  try {
    const body = req.body || {};
    const phones = body.phones || body.recipients || [];
    const message = body.message;
    const delayMs = body.delayMs ?? body.delay_ms ?? 2000;
    const sessionKey =
      body.session_token || req.headers['x-session-token'] || 'default';
    const list = Array.isArray(phones) ? phones : [];

    if (!list.length || !message) {
      return res.status(400).json({ ok: false, error: 'قائمة الأرقام والرسالة مطلوبة' });
    }

    const sock = await getOrCreateSocket(sessionKey);
    if (!sock?.user) {
      return res.status(400).json({ ok: false, error: 'رقم الواتساب غير متصل بعد' });
    }

    const results = [];
    for (const rawPhone of list) {
      const jid = formatPhoneToJid(rawPhone);
      if (!jid) {
        results.push({ phone: rawPhone, ok: false, error: 'رقم غير صالح' });
        continue;
      }

      try {
        await sock.sendMessage(jid, { text: String(message) });
        results.push({ phone: jid.split('@')[0], ok: true });
      } catch (sendErr) {
        results.push({ phone: jid.split('@')[0], ok: false, error: sendErr.message });
      }

      await sleep(Math.min(Math.max(Number(delayMs) || 2000, 800), 15000));
    }

    res.json({ ok: true, results });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Baileys server running on port ${PORT}`);
});
