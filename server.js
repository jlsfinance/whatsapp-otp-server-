// WhatsApp OTP server — Baileys, session Postgres me (Render restart par login nahi udta)
// Env: DATABASE_URL (Neon/Supabase free Postgres), API_KEY, WA_PHONE (pairing ke liye, optional), PORT
const http = require('http');
const pino = require('pino');
const { Pool } = require('pg');
const {
  default: makeWASocket, fetchLatestBaileysVersion, Browsers,
  DisconnectReason, initAuthCreds, BufferJSON, proto, makeCacheableSignalKeyStore,
} = require('@whiskeysockets/baileys');

const PORT = process.env.PORT || 10000;
const API_KEY = process.env.API_KEY || '';
const PAIR_CODE_TTL_MS = 2 * 60 * 1000; // pairing code sirf 2 minute valid
let sock = null, connected = false, qrSeen = false, pairingCode = null, pairingAt = null;
let pairingPromise = null; // ek samay par ek hi code bane, warna pehla code bekaar ho jayega

function pairingAgeMs() {
  return pairingAt ? Date.now() - new Date(pairingAt).getTime() : Infinity;
}
function freshPairingCode() {
  if (connected || !pairingCode) return null;
  if (pairingAgeMs() > PAIR_CODE_TTL_MS) { pairingCode = null; pairingAt = null; return null; }
  return pairingCode;
}
// Fresh code ho to wahi do; expire ho gaya ho aur socket taiyaar ho to naya banao.
// Code WA_PHONE wale number se bandha hota hai — use sirf usi number ka WhatsApp accept kar sakta hai,
// isliye /pair-code bina API key ke dena surakshit hai. Connected hote hi ye band ho jata hai.
async function ensurePairingCode() {
  if (connected) { pairingCode = null; pairingAt = null; return null; }
  const fresh = freshPairingCode();
  if (fresh) return fresh;
  if (!sock || !qrSeen || !process.env.WA_PHONE) return null;
  if (pairingPromise) return pairingPromise;
  pairingPromise = (async () => {
    try {
      const code = await sock.requestPairingCode(process.env.WA_PHONE.replace(/\D/g, ''));
      pairingCode = code?.match(/.{1,4}/g)?.join('-') || code;
      pairingAt = new Date().toISOString();
      console.log('PAIRING_CODE taiyaar hai (GET /pair-code, 2 minute valid)');
      return pairingCode;
    } catch (e) { console.log('PAIRING_ERROR', e.message); return null; }
    finally { pairingPromise = null; }
  })();
  return pairingPromise;
}

// ---------- Postgres auth state ----------
const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 3 })
  : null;
const mem = new Map(); // sirf local synthetic test ke liye, DATABASE_URL na ho tab

async function kvGet(key) {
  if (!pool) return mem.has(key) ? JSON.parse(mem.get(key), BufferJSON.reviver) : null;
  const r = await pool.query('SELECT value FROM wa_auth WHERE key=$1', [key]);
  return r.rows.length ? JSON.parse(r.rows[0].value, BufferJSON.reviver) : null;
}
async function kvSet(key, value) {
  const s = JSON.stringify(value, BufferJSON.replacer);
  if (!pool) { mem.set(key, s); return; }
  await pool.query(
    'INSERT INTO wa_auth(key,value,updated_at) VALUES($1,$2,now()) ON CONFLICT(key) DO UPDATE SET value=$2, updated_at=now()',
    [key, s]);
}
async function kvDel(key) {
  if (!pool) { mem.delete(key); return; }
  await pool.query('DELETE FROM wa_auth WHERE key=$1', [key]);
}

async function usePostgresAuthState() {
  if (pool) await pool.query(
    'CREATE TABLE IF NOT EXISTS wa_auth(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMPTZ DEFAULT now())');
  const creds = (await kvGet('creds')) || initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const out = {};
          for (const id of ids) {
            let v = await kvGet(`${type}-${id}`);
            if (type === 'app-state-sync-key' && v) v = proto.Message.AppStateSyncKeyData.fromObject(v);
            out[id] = v;
          }
          return out;
        },
        set: async (data) => {
          for (const type of Object.keys(data)) {
            for (const id of Object.keys(data[type])) {
              const v = data[type][id];
              if (v) await kvSet(`${type}-${id}`, v); else await kvDel(`${type}-${id}`);
            }
          }
        },
      },
    },
    saveCreds: () => kvSet('creds', creds),
  };
}

// ---------- WhatsApp ----------
async function startWhatsApp() {
  const { state, saveCreds } = await usePostgresAuthState();
  const { version } = await fetchLatestBaileysVersion();
  console.log(new Date().toISOString(), 'WA version', version.join('.'), 'registered:', state.creds.registered, 'db:', !!pool);
  sock = makeWASocket({
    version,
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })) },
    logger: pino({ level: process.env.LOG_LEVEL || 'warn' }),
    browser: Browsers.ubuntu('Chrome'),
    printQRInTerminal: false,
    markOnlineOnConnect: false,
  });
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', async (u) => {
    if (u.qr) {
      qrSeen = true;
      // WA_PHONE set ho aur registered na ho to pairing code apne-aap;
      // purana code 2 minute se purana ho to ensurePairingCode naya bana dega
      if (!state.creds.registered && process.env.WA_PHONE) await ensurePairingCode();
    }
    if (u.connection === 'open') { connected = true; pairingCode = null; pairingAt = null; console.log('CONNECTED as', sock.user?.id); }
    if (u.connection === 'close') {
      connected = false;
      const code = u.lastDisconnect?.error?.output?.statusCode;
      console.log('CLOSED code', code);
      if (code === DisconnectReason.loggedOut) {
        console.log('Logged out — session saaf karke dobara pairing lagegi');
        if (pool) await pool.query('DELETE FROM wa_auth'); else mem.clear();
        pairingCode = null; pairingAt = null; qrSeen = false;
        setTimeout(startWhatsApp, 3000);
      } else {
        setTimeout(startWhatsApp, 2000); // restartRequired / network — session DB me hai, login bana rahega
      }
    }
  });
}

// ---------- HTTP API ----------
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
// /pair-code par halki rate-limit: ek IP se minute me 120 se zyada nahi
const pairCodeHits = new Map();
function pairCodeRateLimited(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const now = Date.now();
  const hits = (pairCodeHits.get(ip) || []).filter(t => now - t < 60 * 1000);
  hits.push(now);
  pairCodeHits.set(ip, hits);
  if (pairCodeHits.size > 1000) pairCodeHits.clear();
  return hits.length > 120;
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/health') return send(res, 200, { ok: true, connected, at: new Date().toISOString() });
  // Pairing code bina API key: code sirf WA_PHONE wale WhatsApp me daalne se kaam karta hai,
  // 2 minute me expire ho jata hai, aur connected hone ke baad ye rasta band hai.
  if (url.pathname === '/pair-code' && req.method === 'GET') {
    if (pairCodeRateLimited(req)) return send(res, 429, { error: 'bahut zyada koshish, 1 minute baad phir' });
    if (connected) { pairingCode = null; pairingAt = null; return send(res, 409, { connected: true, pairingCode: null }); }
    const code = await ensurePairingCode();
    if (!code) return send(res, 503, { connected: false, pairingCode: null, error: 'code taiyaar nahi, kuch second baad phir' });
    const expiresAt = new Date(new Date(pairingAt).getTime() + PAIR_CODE_TTL_MS).toISOString();
    return send(res, 200, { connected: false, pairingCode: code, pairingAt, expiresAt, validForSeconds: Math.max(0, Math.round((PAIR_CODE_TTL_MS - pairingAgeMs()) / 1000)) });
  }
  if (!API_KEY || req.headers['x-api-key'] !== API_KEY) return send(res, 401, { error: 'unauthorized' });
  let body = {};
  if (req.method === 'POST') {
    const chunks = []; for await (const c of req) chunks.push(c);
    try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { return send(res, 400, { error: 'bad json' }); }
  }
  try {
    if (url.pathname === '/status') return send(res, 200, { connected, user: sock?.user?.id || null, db: !!pool });
    if (url.pathname === '/pair-status') return send(res, 200, { connected, pairingCode: freshPairingCode(), pairingAt });
    if (url.pathname === '/pair' && req.method === 'POST') {
      const phone = String(body.phone || '').replace(/\D/g, '');
      if (!/^\d{10,15}$/.test(phone)) return send(res, 400, { error: 'phone digits with country code' });
      if (connected) return send(res, 200, { connected: true });
      if (!qrSeen) return send(res, 503, { error: 'socket taiyaar nahi, 10 second baad phir' });
      const code = await sock.requestPairingCode(phone);
      pairingCode = code?.match(/.{1,4}/g)?.join('-') || code;
      pairingAt = new Date().toISOString();
      return send(res, 200, { pairingCode, pairingAt, note: '~2 minute valid' });
    }
    if (url.pathname === '/send' && req.method === 'POST') {
      const phone = String(body.phone || '').replace(/\D/g, '');
      const text = String(body.text || '');
      if (!/^\d{10,15}$/.test(phone) || !text) return send(res, 400, { error: 'phone aur text chahiye' });
      if (!connected) return send(res, 503, { error: 'whatsapp connected nahi' });
      const r = await sock.sendMessage(phone + '@s.whatsapp.net', { text });
      return send(res, 200, { sent: true, id: r.key.id });
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) { return send(res, 500, { error: e.message }); }
});

server.listen(PORT, () => console.log('HTTP chalu port', PORT));
if (process.env.WA_DISABLED !== '1') startWhatsApp().catch(e => { console.error('FATAL', e); process.exit(1); });

// ---------- Keep-alive ping (har 10 minute) ----------
// Render free 15 minute me so jata hai. SELF_PING_URL = apna public URL, maslan https://wa-otp.onrender.com/health
// Ye self-ping jagte hue rakhta hai; so jaye to bahari ping (cron-job.org / UptimeRobot free) jagayega — dono lagao.
if (process.env.SELF_PING_URL) {
  setInterval(() => {
    fetch(process.env.SELF_PING_URL).then(r => console.log('ping', r.status)).catch(e => console.log('ping fail', e.message));
  }, 10 * 60 * 1000);
  console.log('Keep-alive ping har 10 minute:', process.env.SELF_PING_URL);
}
