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
const statuses = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizePhoneDigits(rawPhone) {
  let digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return '';
  // لو رقم مصري يبدأ بـ 01 بطول 11 رقم نضيف كود مصر 20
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

async function getOrCreateSocket(sessionKey, phoneForPairing = null, forceFreshPairing = false) {
  const cleanPhone = phoneForPairing ? normalizePhoneDigits(phoneForPairing) : null;

  if (sockets.has(sessionKey) && !forceFreshPairing) {
    const existing = sockets.get(sessionKey);
    if (cleanPhone && !existing.authState?.creds?.registered) {
      await sleep(1200);
      const code = await existing.requestPairingCode(cleanPhone);
      pairingCodes.set(sessionKey, code);
      statuses.set(sessionKey, 'pairing');
    }
    return existing;
  }

  // لو بنطلب كود ربط جديد، نقفل أي سوكيت قديم لنفس الجلسة عشان الكود يتولد نظيف
  if (sockets.has(sessionKey) && forceFreshPairing) {
    const oldSock = sockets.get(sessionKey);
    sockets.delete(sessionKey);
    try {
      oldSock.end?.(new Error('Restarting for fresh pairing code'));
    } catch (_) {}
  }

  pairingCodes.delete(sessionKey);
  const { state, saveCreds } = await useSupabaseAuthState(supabase, sessionKey);
  const { version } = await fetchLatestBaileysVersion();

  statuses.set(sessionKey, state.creds.registered ? 'connected' : 'connecting');

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    auth: state,
    printQRInTerminal: false,
    browser: ['Ubuntu', 'Chrome', '22.04.4'],
  });

  sockets.set(sessionKey, sock);

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;

    if (connection === 'open') {
      statuses.set(sessionKey, 'connected');
      pairingCodes.delete(sessionKey);
    } else if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      statuses.set(sessionKey, shouldReconnect ? 'reconnecting' : 'disconnected');

      if (sockets.get(sessionKey) === sock) {
        sockets.delete(sessionKey);
      }

      if (!shouldReconnect) {
        pairingCodes.delete(sessionKey);
        await supabase.from('wa_sessions').delete().like('session_key', `${sessionKey}:%`);
      }
    }
  });

  if (cleanPhone && !state.creds.registered) {
    statuses.set(sessionKey, 'pairing');
    await sleep(2500);
    const code = await sock.requestPairingCode(cleanPhone);
    pairingCodes.set(sessionKey, code);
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

// حالة الاتصال وكود الربط
app.get('/api/wa/status', async (req, res) => {
  try {
    const sessionToken =
      req.query.session_token || req.headers['x-session-token'] || 'default';
    const sock = sockets.get(sessionToken);
    const isConnected = Boolean(sock?.user) || statuses.get(sessionToken) === 'connected';

    res.json({
      ok: true,
      connected: isConnected,
      status: isConnected ? 'connected' : statuses.get(sessionToken) || 'disconnected',
      pairingCode: pairingCodes.get(sessionToken) || null,
      phone: sock?.user?.id ? sock.user.id.split(':')[0] : null,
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
      return res.status(503).json({
        ok: false,
        error: 'تعذر توليد كود الربط حالياً، حاول مرة أخرى بعد ثوانٍ',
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

// إرسال حملة لعدة أرقام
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
