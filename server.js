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
// WhatsApp socket bina pairing ke ~160 second me band ho jata hai (408). Code usi socket
// se bandha hai: socket ke aakhiri hisse me bana code phone tak jaate-jaate mar jata hai
// ("couldn't link device"). Isliye code sirf taaze socket par banao.
const SOCKET_MAX_AGE_FOR_PAIR_MS = 45 * 1000;
let sock = null, connected = false, qrSeen = false, pairingCode = null, pairingAt = null;
let sockStartedAt = 0, sockSeq = 0, starting = false, lastCloseCode = null, lastQrAt = null, credsRegistered = false, lastPairingError = null;
let pairingPromise = null; // ek samay par ek hi code bane, warna pehla code bekaar ho jayega

function pairingAgeMs() {
  return pairingAt ? Date.now() - new Date(pairingAt).getTime() : Infinity;
}
function socketAgeMs() { return sockStartedAt ? Date.now() - sockStartedAt : Infinity; }
function freshPairingCode() {
  if (connected || !pairingCode) return null;
  if (pairingAgeMs() > PAIR_CODE_TTL_MS) { pairingCode = null; pairingAt = null; return null; }
  return pairingCode;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Fresh code ho to wahi do; expire ho gaya ho aur socket taiyaar ho to naya banao.
// Code WA_PHONE wale number se bandha hota hai — use sirf usi number ka WhatsApp accept kar sakta hai,
// isliye /pair-code bina API key ke dena surakshit hai. Connected hote hi ye band ho jata hai.
async function ensurePairingCode() {
  if (connected) { pairingCode = null; pairingAt = null; return null; }
  const fresh = freshPairingCode();
  if (fresh) return fresh;
  if (!process.env.WA_PHONE || process.env.WA_DISABLED === '1') return null;
  if (pairingPromise) return pairingPromise;
  pairingPromise = (async () => {
    try {
      // Socket purana hai ya taiyaar nahi: taaza socket chalao taaki code ko
      // poori ~160 second ki khidki mile, phir code banao.
      if (!sock || socketAgeMs() > SOCKET_MAX_AGE_FOR_PAIR_MS) {
        console.log('PAIRING ke liye taaza socket (purani umar sec:', Math.round(socketAgeMs() / 1000), ')');
        pairingCode = null; pairingAt = null;
        await startWhatsApp(true);
      }
      // Taaza socket hai par QR abhi nahi aaya: restart mat karo, intezaar karo
      for (let i = 0; i < 40 && !qrSeen && !connected; i++) await sleep(500);
      if (connected) return null;
      if (!sock || !qrSeen) { console.log('PAIRING_ERROR socket taiyaar nahi'); return null; }
      const mySock = sock;
      const code = await mySock.requestPairingCode(process.env.WA_PHONE.replace(/\D/g, ''));
      if (sock !== mySock) { console.log('PAIRING_ERROR socket beech me badal gaya'); return null; }
      pairingCode = code?.match(/.{1,4}/g)?.join('-') || code;
      pairingAt = new Date().toISOString();
      console.log('PAIRING_CODE taiyaar hai (GET /pair-code), socket umar sec:', Math.round(socketAgeMs() / 1000));
      return pairingCode;
    } catch (e) { lastPairingError = e.message; console.log('PAIRING_ERROR', e.message); return null; }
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
async function startWhatsApp(forceFresh = false) {
  if (starting) { for (let i = 0; i < 40 && starting; i++) await sleep(500); if (!forceFresh) return; }
  starting = true;
  try {
    const mySeq = ++sockSeq;
    if (sock) { try { sock.end(undefined); } catch {} }
    qrSeen = false; pairingCode = null; pairingAt = null;
    let { state, saveCreds } = await usePostgresAuthState();
    // Pairing aadhi reh gayi ho to creds.me/pairingCode DB me save ho jate hain.
    // Agla socket unhi se login ki koshish karta hai, QR aata hi nahi aur code
    // link nahi hota. Registered na ho to har start par taaze creds lo.
    const waPhone = (process.env.WA_PHONE || '').replace(/\D/g, '');
    const mePhone = (state.creds.me?.id || '').split('@')[0].split(':')[0];
    if (!state.creds.registered && (mePhone || state.creds.pairingCode)) {
      console.log('Unregistered purane creds saaf kiye (meLast4:', mePhone.slice(-4) || null, ')');
      if (pool) await pool.query('DELETE FROM wa_auth'); else mem.clear();
      ({ state, saveCreds } = await usePostgresAuthState());
    }
    const { version } = await fetchLatestBaileysVersion();
    console.log(new Date().toISOString(), 'WA version', version.join('.'), 'registered:', state.creds.registered, 'db:', !!pool, 'waPhoneLast4:', waPhone.slice(-4) || null);
    const mySock = makeWASocket({
      version,
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })) },
      logger: pino({ level: process.env.LOG_LEVEL || 'warn' }),
      browser: Browsers.ubuntu('Chrome'),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
    });
    sock = mySock; credsRegistered = !!state.creds.registered;
    sockStartedAt = Date.now();
    mySock.ev.on('creds.update', saveCreds);
    mySock.ev.on('connection.update', async (u) => {
      if (mySeq !== sockSeq) return; // purana socket, ignore
      if (u.qr) { qrSeen = true; lastQrAt = new Date().toISOString(); } // code sirf maangne par banta hai, har QR par nahi (churn se code bekaar hota hai)
      if (u.isNewLogin) console.log('PAIRING_ATTEMPT new login');
      if (u.connection === 'open') { connected = true; pairingCode = null; pairingAt = null; console.log('CONNECTED as', mySock.user?.id); }
      if (u.connection === 'close') {
        connected = false;
        // Band socket ka code bekaar hai — cache se kabhi mat do
        pairingCode = null; pairingAt = null; qrSeen = false;
        const code = u.lastDisconnect?.error?.output?.statusCode; lastCloseCode = code || null;
        console.log('CLOSED code', code, 'socket umar sec:', Math.round(socketAgeMs() / 1000));
        if (code === DisconnectReason.loggedOut) {
          console.log('Logged out — session saaf karke dobara pairing lagegi');
          if (pool) await pool.query('DELETE FROM wa_auth'); else mem.clear();
        }
        setTimeout(() => { if (mySeq === sockSeq) startWhatsApp(); }, 2000);
      }
    });
  } finally { starting = false; }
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
  if (url.pathname === '/health') return send(res, 200, { ok: true, connected, at: new Date().toISOString(), waPhoneLast4: (process.env.WA_PHONE || '').replace(/\D/g, '').slice(-4) || null, socketAgeSec: sockStartedAt ? Math.round(socketAgeMs() / 1000) : null, pairingAt, qrSeen, lastQrAt, lastCloseCode, credsRegistered, lastPairingError });
  // Pairing code bina API key: code sirf WA_PHONE wale WhatsApp me daalne se kaam karta hai,
  // 2 minute me expire ho jata hai, aur connected hone ke baad ye rasta band hai.
  if (url.pathname === '/pair-code' && req.method === 'GET') {
    if (pairCodeRateLimited(req)) return send(res, 429, { error: 'bahut zyada koshish, 1 minute baad phir' });
    if (connected) { pairingCode = null; pairingAt = null; return send(res, 409, { connected: true, pairingCode: null }); }
    const code = await ensurePairingCode();
    if (!code) return send(res, 503, { connected: false, pairingCode: null, error: 'code taiyaar nahi, kuch second baad phir' });
    const expiresAt = new Date(new Date(pairingAt).getTime() + PAIR_CODE_TTL_MS).toISOString();
    return send(res, 200, { connected: false, pairingCode: code, pairingAt, expiresAt, validForSeconds: Math.max(0, Math.round((PAIR_CODE_TTL_MS - pairingAgeMs()) / 1000)), waPhoneLast4: (process.env.WA_PHONE || '').replace(/\D/g, '').slice(-4) || null, socketAgeSec: Math.round(socketAgeMs() / 1000) });
  }
  if (!API_KEY || req.headers['x-api-key'] !== API_KEY) return send(res, 401, { error: 'unauthorized' });
  let body = {};
  if (req.method === 'POST') {
    const chunks = []; for await (const c of req) chunks.push(c);
    try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { return send(res, 400, { error: 'bad json' }); }
  }
  try {
    if (url.pathname === '/status') return send(res, 200, { connected, user: sock?.user?.id || null, db: !!pool });
    if (url.pathname === '/pair-status') return send(res, 200, { connected, pairingCode: freshPairingCode(), pairingAt, qrSeen, lastQrAt, lastCloseCode, credsRegistered, lastPairingError });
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
