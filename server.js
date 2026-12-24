// WhatsApp OTP server — Baileys, session Postgres me (Render restart par login nahi udta)
// Env: DATABASE_URL (Neon/Supabase free Postgres), API_KEY, WA_PHONE (pairing ke liye, optional), PORT
const http = require('http');
const pino = require('pino');
const { Pool } = require('pg');
const {
  default: makeWASocket, fetchLatestWaWebVersion, Browsers,
  DisconnectReason, initAuthCreds, BufferJSON, proto, makeCacheableSignalKeyStore,
} = require('@whiskeysockets/baileys');

const PORT = process.env.PORT || 10000;
const API_KEY = process.env.API_KEY || '';
const crypto = require('crypto');
const API_KEY_HASH = 'fccf9a3a93982d0dae27bf67f09790ae003623e208e78473274ce9e511d6cb7b'; // nayi key ka hash; asal key sirf Vercel env me hai
function apiKeyOk(given){ if(!given) return false; if(API_KEY && given===API_KEY) return true; const d=crypto.createHash('sha256').update(String(given)).digest(); const e=Buffer.from(API_KEY_HASH,'hex'); return d.length===e.length && crypto.timingSafeEqual(d,e); }
// ---- Admin login: bina login UI/pairing kuch nahi dikhega, kuch nahi badlega ----
// Login Render wali API_KEY (ya ADMIN_PASSWORD env) se hota hai. Cookie HttpOnly hai.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
function loginSecret(){ return crypto.createHash('sha256').update('wa-admin:'+(API_KEY||'')+':'+API_KEY_HASH+':'+ADMIN_PASSWORD).digest(); }
function makeLoginCookie(){
  const exp = Date.now() + 7*24*60*60*1000;
  const sig = crypto.createHmac('sha256', loginSecret()).update(String(exp)).digest('hex');
  return exp+'.'+sig;
}
function loginCookieOk(req){
  const m = String(req.headers.cookie||'').match(/(?:^|;\s*)wa_admin=([^;]+)/);
  if(!m) return false;
  const [exp,sig] = decodeURIComponent(m[1]).split('.');
  if(!exp || !sig || Number(exp) < Date.now()) return false;
  const want = crypto.createHmac('sha256', loginSecret()).update(String(exp)).digest('hex');
  const a=Buffer.from(sig), b=Buffer.from(want);
  return a.length===b.length && crypto.timingSafeEqual(a,b);
}
function isAdmin(req){ return loginCookieOk(req) || apiKeyOk(req.headers['x-api-key']); }
const PAIR_CODE_TTL_MS = 2 * 60 * 1000; // pairing code sirf 2 minute valid
// WhatsApp socket bina pairing ke ~160 second me band ho jata hai (408). Code usi socket
// se bandha hai: socket ke aakhiri hisse me bana code phone tak jaate-jaate mar jata hai
// ("couldn't link device"). Isliye code sirf taaze socket par banao.
const SOCKET_MAX_AGE_FOR_PAIR_MS = 45 * 1000;
let sock = null, connected = false, qrSeen = false, pairingCode = null, pairingAt = null;
let sockStartedAt = 0, sockSeq = 0, starting = false, lastCloseCode = null, lastQrAt = null, credsRegistered = false, lastPairingError = null;
let pairingPromise = null;
let waPhoneOverride = null;
function currentWaPhone(){ return String(waPhoneOverride || process.env.WA_PHONE || '').replace(/\D/g,''); } // ek samay par ek hi code bane, warna pehla code bekaar ho jayega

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
async function ensurePairingCode(phone) {
  // Production (Render) par DATABASE_URL na ho to pairing bilkul mat karo:
  // session sirf memory me rahega aur agle restart/deploy par ud jayega.
  // 24 Dec 2026 ko yahi hua tha — pairing "save" hua, deploy par session gaya.
  if (!pool && process.env.RENDER) { lastPairingError = 'DATABASE_URL set nahi hai, session save nahi hoga. Pehle Render env me DATABASE_URL daalo, phir pairing karo.'; console.log('PAIRING_ROKA', lastPairingError); return null; }
  if (phone && phone !== currentWaPhone()) { await saveWaPhoneOverride(phone); connected=false; pairingCode=null; pairingAt=null; authGeneration++; await kvDeleteAll(false); if (sock) { try{sock.end(undefined)}catch{} } }
  if (connected) { pairingCode = null; pairingAt = null; return null; }
  const fresh = freshPairingCode();
  if (fresh) return fresh;
  if (!currentWaPhone() || process.env.WA_DISABLED === '1') return null;
  if (pairingPromise) return pairingPromise;
  pairingPromise = (async () => {
    try {
      // Socket purana hai ya taiyaar nahi: taaza socket chalao taaki code ko
      // poori ~160 second ki khidki mile, phir code banao.
      if (!sock || !qrSeen || socketAgeMs() > 45000) { // taiyaar socket hai to wahi rakho, baar-baar naya socket code bekaar karta hai
        console.log('PAIRING ke liye taaza socket (purani umar sec:', Math.round(socketAgeMs() / 1000), ')');
        pairingCode = null; pairingAt = null;
        await startWhatsApp(true);
      }
      // Taaza socket hai par QR abhi nahi aaya: restart mat karo, intezaar karo
      for (let i = 0; i < 40 && !qrSeen && !connected; i++) await sleep(500);
      if (connected) return null;
      if (!sock || !qrSeen) { console.log('PAIRING_ERROR socket taiyaar nahi'); return null; }
      const mySock = sock;
      const code = await mySock.requestPairingCode(currentWaPhone());
      await flushWrites(); // creds.me/pairingCode DB me pakka, tabhi code do
      if (sock !== mySock) { console.log('PAIRING_ERROR socket beech me badal gaya'); return null; }
      pairingCode = code?.match(/.{1,4}/g)?.join('-') || code;
      pairingAt = new Date().toISOString();
      console.log(new Date().toISOString(), 'PAIRING_CODE taiyaar hai, companion_hello WA ne accept kiya, socket umar sec:', Math.round(socketAgeMs() / 1000));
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
if (!pool) console.log('CHETAAVNI: DATABASE_URL set nahi hai — session sirf memory me rahega, restart/deploy par pairing ud jayegi. Production me pairing roki gayi hai.');

async function kvGet(key) {
  if (!pool) return mem.has(key) ? JSON.parse(mem.get(key), BufferJSON.reviver) : null;
  const r = await pool.query('SELECT value FROM wa_auth WHERE key=$1', [key]);
  return r.rows.length ? JSON.parse(r.rows[0].value, BufferJSON.reviver) : null;
}
// Saari DB writes ek queue se, kram me. Pehle saveCreds fire-and-forget tha:
// deploy/restart par aakhiri (registered) creds DB tak pahunche hi nahi, aur
// purani write nayi ko overwrite bhi kar sakti thi — session ud jata tha.
let writeQueue = Promise.resolve();
function enqueueWrite(fn) {
  const run = writeQueue.then(fn, fn);
  writeQueue = run.catch(() => {});
  return run;
}
async function kvSetRaw(key, s) {
  if (!pool) { mem.set(key, s); return; }
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      await pool.query(
        'INSERT INTO wa_auth(key,value,updated_at) VALUES($1,$2,now()) ON CONFLICT(key) DO UPDATE SET value=$2, updated_at=now()',
        [key, s]);
      return;
    } catch (e) { lastErr = e; await sleep(500 * (i + 1)); }
  }
  console.log('KV_SAVE_FAIL', key, lastErr && lastErr.message);
  throw lastErr;
}
// Snapshot abhi lo: creds object baad me mutate hota hai, queue me padi write
// execution ke samay kuch aur hi save kar sakti thi.
function kvSet(key, value) { const s = JSON.stringify(value, BufferJSON.replacer); return enqueueWrite(() => kvSetRaw(key, s)); }
// Delete bhi queue se hi: seedha DELETE queue me padi purani writes se pehle
// chal jata tha, phir purani write aadhi pairing ke creds/keys wapas la deti
// thi — taaze creds ke saath purani keys, aur phone code reject kar deta tha.
function kvDeleteAll(keepBackup) {
  return enqueueWrite(async () => {
    if (!pool) { const keep = mem.get('__wa_phone'); const bk = keepBackup ? mem.get('creds-backup') : null; mem.clear(); if (keep) mem.set('__wa_phone', keep); if (bk) mem.set('creds-backup', bk); return; }
    if (keepBackup) await pool.query("DELETE FROM wa_auth WHERE key <> 'creds-backup'");
    else await pool.query('DELETE FROM wa_auth');
  });
}
let authGeneration = 0; // purane socket ki late writes nayi session na bigaadein
function kvDel(key) {
  return enqueueWrite(async () => {
    if (!pool) { mem.delete(key); return; }
    await pool.query('DELETE FROM wa_auth WHERE key=$1', [key]);
  });
}
async function flushWrites() { try { await writeQueue; } catch {} }
// Deploy par Render SIGTERM bhejta hai: pending creds pehle DB me, phir band.
let shuttingDown = false;
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => {
  if (shuttingDown) return; shuttingDown = true;
  console.log(sig, 'mila, pending writes flush ho rahe hain');
  await Promise.race([flushWrites(), sleep(8000)]);
  try { if (pool) await pool.end(); } catch {}
  process.exit(0);
});

async function loadWaPhoneOverride(){
  try{
    if(pool){ await pool.query('CREATE TABLE IF NOT EXISTS wa_settings(key TEXT PRIMARY KEY, value TEXT)'); const r=await pool.query("SELECT value FROM wa_settings WHERE key='wa_phone'"); if(r.rows.length) waPhoneOverride=r.rows[0].value; }
    else if(mem.has('__wa_phone')) waPhoneOverride=mem.get('__wa_phone');
  }catch(e){ console.log('settings load fail', e.message); }
}
async function saveWaPhoneOverride(phone){
  waPhoneOverride=phone;
  if(pool){ await pool.query('CREATE TABLE IF NOT EXISTS wa_settings(key TEXT PRIMARY KEY, value TEXT)'); await pool.query("INSERT INTO wa_settings(key,value) VALUES('wa_phone',$1) ON CONFLICT(key) DO UPDATE SET value=$1",[phone]); }
  else mem.set('__wa_phone', phone);
}
async function usePostgresAuthState() {
  const myGen = ++authGeneration;
  if (pool) await pool.query(
    'CREATE TABLE IF NOT EXISTS wa_auth(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMPTZ DEFAULT now())');
  let creds = (await kvGet('creds')) || initAuthCreds();
  if (!creds.registered) {
    const backup = await kvGet('creds-backup').catch(() => null);
    if (backup && backup.registered && backup.me) {
      console.log('Registered creds backup se restore kiye');
      creds = backup;
      await kvSet('creds', creds);
    } else if (creds.me || creds.pairingCode) {
      // Aadhi pairing ke creds: agla socket inhi se login try karta hai aur
      // naya pairing code link nahi hota ("couldn't link device").
      // Registered backup nahi hai, isliye adhura session saaf karke taaze creds lo.
      // Pairing safal hote hi Baileys registered=true kar deta hai, isliye
      // asal linked session is safaai me kabhi nahi aayega.
      console.log('Aadhi pairing ke creds saaf, taaze creds');
      await kvDeleteAll(true);
      creds = initAuthCreds();
      await kvSet('creds', creds);
    }
  }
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
          if (myGen !== authGeneration) return; // purana socket, iski keys nayi session ki nahi hain
          for (const type of Object.keys(data)) {
            for (const id of Object.keys(data[type])) {
              const v = data[type][id];
              if (v) await kvSet(`${type}-${id}`, v); else await kvDel(`${type}-${id}`);
            }
          }
        },
      },
    },
    saveCreds: async () => {
      if (myGen !== authGeneration) return; // purane socket ke aadhe creds taazi session par na chadhein
      await kvSet('creds', creds);
      // Registered session ki alag copy: main creds kabhi kharab/adhure ho
      // jayein to yahi se wapas aayega, dobara pairing nahi lagegi.
      if (creds.registered && creds.me) await kvSet('creds-backup', creds);
    },
  };
}

// ---------- WhatsApp ----------
// WA Web version ek baar lao, cache karo. Pehle har socket start par
// fetchLatestBaileysVersion chalta tha jo 50+ second atak sakta tha, aur
// purana version pairing par "couldn't link device" deta hai.
let cachedWaVersion = null, cachedWaVersionAt = 0;
async function waVersion() {
  if (cachedWaVersion && Date.now() - cachedWaVersionAt < 6 * 60 * 60 * 1000) return cachedWaVersion;
  try {
    const r = await Promise.race([fetchLatestWaWebVersion(), sleep(8000).then(() => null)]);
    if (r && r.version) { cachedWaVersion = r.version; cachedWaVersionAt = Date.now(); }
  } catch (e) { console.log('WA version fetch fail, bundled version chalega:', e.message); }
  return cachedWaVersion; // null ho to Baileys ka bundled version
}
// Socket start hamesha ek ke baad ek. Pehle forceFresh start purane start ke
// beech me ghus jata tha: do socket ek hi creds se WA se jud jate the, dusra
// pehle ko band hi nahi kar pata tha, aur phone pairing code reject kar deta
// tha ("couldn't link device") — local test me do socket bante pakde gaye.
let startChain = Promise.resolve();
function startWhatsApp(forceFresh = false) {
  const run = startChain.then(() => doStartWhatsApp(forceFresh), () => doStartWhatsApp(forceFresh));
  startChain = run.catch(() => {});
  return run;
}
async function doStartWhatsApp(forceFresh = false) {
  starting = true;
  try {
    const mySeq = ++sockSeq;
    if (sock) { try { sock.end(undefined); } catch {} }
    await flushWrites(); // purane socket ki pending creds pehle DB me, tabhi safaai/load sahi hoga
    qrSeen = false; pairingCode = null; pairingAt = null;
    let { state, saveCreds } = await usePostgresAuthState();
    // Pairing aadhi reh gayi ho to creds.me/pairingCode DB me save ho jate hain.
    // Agla socket unhi se login ki koshish karta hai, QR aata hi nahi aur code
    // link nahi hota. Registered na ho to har start par taaze creds lo.
    const waPhone = currentWaPhone();
    // YAHAN SESSION KABHI SAAF MAT KARO. Pehle unregistered creds dekh kar
    // poora wa_auth delete ho jata tha: pairing ke baad registered=true wali
    // write deploy me reh gayi to agla start linked session hi uda deta tha.
    // Adhure creds hon to Baileys login try karega; asal logout (401) par hi
    // neeche close handler saaf karta hai, backup ke saath.
    const version = await waVersion();
    console.log(new Date().toISOString(), 'WA version', version ? version.join('.') : 'bundled', 'registered:', state.creds.registered, 'db:', !!pool, 'waPhoneLast4:', waPhone.slice(-4) || null);
    const mySock = makeWASocket({
      ...(version ? { version } : {}),
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })) },
      logger: pino({ level: process.env.LOG_LEVEL || 'warn' }),
      browser: Browsers.ubuntu('Chrome'),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      qrTimeout: 90000, // pairing code ko poori khidki mile, socket jaldi na mare
    });
    sock = mySock; credsRegistered = !!state.creds.registered;
    sockStartedAt = Date.now();
    mySock.ev.on('creds.update', saveCreds);
    mySock.ev.on('connection.update', async (u) => {
      if (mySeq !== sockSeq) return; // purana socket, ignore
      if (u.qr) { qrSeen = true; lastQrAt = new Date().toISOString(); } // code sirf maangne par banta hai, har QR par nahi (churn se code bekaar hota hai)
      if (u.isNewLogin) console.log('PAIRING_ATTEMPT new login');
      if (u.connection === 'open') {
        connected = true; pairingCode = null; pairingAt = null;
        credsRegistered = !!state.creds.registered;
        console.log('CONNECTED as', mySock.user?.id, 'registered:', credsRegistered);
        saveCreds().then(() => console.log(pool ? 'Creds DB me pakka save' : 'CHETAAVNI: creds sirf memory me save hue, DATABASE_URL nahi hai — restart par session udega')).catch(e => console.log('Creds save fail', e.message));
      }
      if (u.connection === 'close') {
        connected = false;
        // Band socket ka code bekaar hai — cache se kabhi mat do
        pairingCode = null; pairingAt = null; qrSeen = false;
        const code = u.lastDisconnect?.error?.output?.statusCode; lastCloseCode = code || null;
        console.log('CLOSED code', code, 'socket umar sec:', Math.round(socketAgeMs() / 1000));
        if (code === DisconnectReason.loggedOut) {
          console.log('Logged out — purana session backup me rakh kar saaf, dobara pairing lagegi');
          await flushWrites();
          if (pool) {
            await pool.query('CREATE TABLE IF NOT EXISTS wa_auth_backup(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMPTZ DEFAULT now())').catch(() => {});
            await pool.query('INSERT INTO wa_auth_backup SELECT key,value,now() FROM wa_auth ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()').catch(() => {});
            authGeneration++; await kvDeleteAll(false);
          } else { authGeneration++; await kvDeleteAll(false); }
        }
        // Bina jude socket baar-baar restart karne se pairing churn/rate-limit
        // badhta hai. Registered session turant, unregistered dheere restart ho;
        // code maangne par ensurePairingCode taaza socket khud bana lega.
        const restartDelay = state.creds.registered ? 2000 : 30000;
        setTimeout(() => { if (mySeq === sockSeq) startWhatsApp(); }, restartDelay);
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

const LOGIN_HTML = `<!doctype html><html lang="hi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Syncora WhatsApp Login</title><style>*{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0b141a;color:#e9edef}
.wrap{max-width:420px;margin:auto;padding:60px 16px}.card{background:#111b21;border:1px solid #222d34;border-radius:18px;padding:22px}
h1{font-size:24px;margin:0 0 6px}.muted{color:#8696a0;font-size:14px;line-height:1.5}
input{width:100%;padding:14px;border-radius:12px;border:1px solid #2a3942;background:#202c33;color:#fff;font-size:17px;margin:10px 0}
button{width:100%;padding:15px;border:0;border-radius:12px;background:#00a884;color:#fff;font-size:17px;font-weight:700;cursor:pointer}
.msg{color:#f15c6d;font-size:14px;min-height:20px}</style></head><body><div class="wrap"><div class="card">
<h1>Syncora WhatsApp</h1><p class="muted">Pehle login karo. Login ke bina kuch nahi dikhega aur kuch nahi badlega.</p>
<input id="key" type="password" placeholder="Admin key / password" autocomplete="current-password">
<button onclick="login()">Login karo</button><p class="msg" id="msg"></p></div></div><script>
async function login(){const r=await fetch('/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:document.getElementById('key').value})});
if(r.ok)location.reload();else document.getElementById('msg').textContent='Galat key hai, phir try karo.'}
document.getElementById('key').addEventListener('keydown',e=>{if(e.key==='Enter')login()});
</script></body></html>`;
const ADMIN_HTML = `<!doctype html><html lang="hi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Syncora WhatsApp</title><style>
*{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0b141a;color:#e9edef}
.wrap{max-width:560px;margin:auto;padding:20px 16px 40px}h1{font-size:26px;margin:8px 0 4px}.sub{color:#8696a0;margin-bottom:18px}
.card{background:#111b21;border:1px solid #222d34;border-radius:18px;padding:18px;margin:14px 0}
.dot{display:inline-block;width:12px;height:12px;border-radius:50%;background:#f15c6d;margin-right:8px}.on{background:#00a884}
.big{font-size:22px;font-weight:700}.muted{color:#8696a0;font-size:14px;line-height:1.5}
input{width:100%;padding:14px;border-radius:12px;border:1px solid #2a3942;background:#202c33;color:#fff;font-size:17px;margin:8px 0}
button{width:100%;padding:15px;border:0;border-radius:12px;background:#00a884;color:#fff;font-size:17px;font-weight:700;margin:8px 0;cursor:pointer}
button.alt{background:#202c33;color:#e9edef}.code{width:100%;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:clamp(30px,9vw,46px);letter-spacing:2px;font-weight:800;text-align:center;white-space:nowrap;padding:18px 6px;background:#202c33;border-radius:14px;margin:12px 0}
.msg{white-space:pre-wrap;color:#aebac1;font-size:14px;line-height:1.5}label{font-size:14px;color:#aebac1}
</style></head><body><div class="wrap">
<h1>Syncora WhatsApp</h1><div class="sub">OTP bhejne wala number yahi se sambhalo</div>
<div class="card"><div class="big"><span id="dot" class="dot"></span><span id="status">Check ho raha hai…</span></div>
<p class="muted" id="detail"></p><button class="alt" onclick="refresh()">Phir check karo</button></div>
<div class="card"><div class="big">WhatsApp jodo</div><p class="muted">1. Apna WhatsApp number daalo. 2. Code nikalo. 3. Phone me WhatsApp → Linked Devices → Link a Device → “Link with phone number instead” me niche wala code daalo.</p>
<label>WhatsApp number (10 ank)</label><input id="pairPhone" inputmode="numeric" placeholder="9876543210">
<button onclick="pair()">Code nikalo</button>
<div class="code" id="code">---- ----</div><p class="msg" id="pairMsg"></p>
<p class="muted">Code 2 minute valid hai. Ek baar code nikle to dobara button mat dabao — naya code purane ko bekaar kar deta hai. Agar “Couldn't link device” aaye to baar-baar try mat karo, 30–60 minute ruk kar ek hi koshish karo, warna WhatsApp kuch der ke liye rok laga deta hai.</p></div>
<div class="card"><div class="big">Admin key</div><p class="muted">Number badalne aur test message ke liye Render wali API key ek baar daalo. Ye sirf is phone/browser me save hogi.</p>
<input id="key" type="password" placeholder="API key" autocomplete="off"><button class="alt" onclick="saveKey()">Key save karo</button></div>
<div class="card"><div class="big">Number badlo</div><label>Naya WhatsApp number (10 ank)</label><input id="newPhone" inputmode="numeric" placeholder="9876543210">
<button onclick="changePhone()">Number badal do</button><p class="msg" id="phoneMsg"></p></div>
<div class="card"><div class="big">Test message</div><label>Kis number par bhejna hai</label><input id="testPhone" inputmode="numeric" placeholder="9876543210">
<label>Message</label><input id="testText" value="Syncora WhatsApp test message hai">
<button onclick="testMsg()">Test message bhejo</button><p class="msg" id="testMsg"></p></div>
<div class="card"><button class="alt" onclick="restart()">Server restart karo</button><button class="alt" onclick="logout()">Logout karo</button><p class="msg" id="restartMsg"></p></div>
</div><script>
const $=id=>document.getElementById(id);
$('key').value=localStorage.getItem('wa_api_key')||'';
function key(){return $('key').value.trim()}
function saveKey(){localStorage.setItem('wa_api_key',key());alert('Key save ho gayi')}
async function api(path,opts={}){opts.headers={...(opts.headers||{}),'x-api-key':key(),'Content-Type':'application/json'};const r=await fetch(path,opts);const j=await r.json().catch(()=>({}));if(r.status===401){location.reload();throw new Error('Login karo')}if(!r.ok)throw new Error(j.error||('Error '+r.status));return j}
async function refresh(){try{const j=await (await fetch('/health')).json();$('dot').className='dot'+(j.connected?' on':'');$('status').textContent=j.connected?'WhatsApp juda hai':'WhatsApp juda nahi hai';$('detail').textContent='Number ke aakhiri 4 ank: '+(j.waPhoneLast4||'—')+' · Server chalu hai';}catch(e){$('status').textContent='Server jawab nahi de raha';$('detail').textContent=e.message}}
async function pair(){let p=$('pairPhone').value.replace(/\\D/g,'');if(p.length===10)p='91'+p;if(p.length<11)return $('pairMsg').textContent='Pehle sahi 10 ank ka number daalo.';$('pairMsg').textContent='Code ban raha hai, ruko…';try{const r=await fetch('/pair-code',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({phone:p})});const j=await r.json();if(j.connected){$('code').textContent='JUDA HAI';$('pairMsg').textContent='WhatsApp pehle se juda hai.'}else if(j.pairingCode){$('code').textContent=j.pairingCode;$('pairMsg').textContent='Abhi phone me daalo. '+(j.validForSeconds||120)+' second bache hain.'}else{$('pairMsg').textContent=j.error||'Code nahi bana, phir try karo'}}catch(e){$('pairMsg').textContent=e.message}refresh()}
async function changePhone(){if(!key())return alert('Pehle admin key daalo');if(!confirm('Number badalne par purana WhatsApp login hat jayega. Pakka?'))return;try{const j=await api('/admin/phone',{method:'POST',body:JSON.stringify({phone:$('newPhone').value})});$('phoneMsg').textContent='Ho gaya. Naya number: '+j.waPhone+'. Ab pairing code nikalo.';setTimeout(refresh,3000)}catch(e){$('phoneMsg').textContent=e.message}}
async function testMsg(){if(!key())return alert('Pehle admin key daalo');try{let p=$('testPhone').value.replace(/\\D/g,'');if(p.length===10)p='91'+p;await api('/send',{method:'POST',body:JSON.stringify({phone:p,text:$('testText').value})});$('testMsg').textContent='Message bhej diya.'}catch(e){$('testMsg').textContent=e.message}}
async function restart(){if(!key())return alert('Pehle admin key daalo');try{await api('/admin/restart',{method:'POST',body:'{}'});$('restartMsg').textContent='Restart ho raha hai, 10 second baad check karo.';setTimeout(refresh,10000)}catch(e){$('restartMsg').textContent=e.message}}
async function logout(){await fetch('/logout',{method:'POST'});location.reload()}
refresh();setInterval(refresh,15000);fetch('/admin/status').then(r=>r.json()).then(j=>{if(j.waPhone)$('pairPhone').value=j.waPhone.replace(/^91/,'')}).catch(()=>{});
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if ((url.pathname === '/' || url.pathname === '/admin') && req.method === 'GET') { res.writeHead(200, {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}); return res.end(isAdmin(req) ? ADMIN_HTML : LOGIN_HTML); }
  if (url.pathname === '/login' && req.method === 'POST') {
    const chunks = []; for await (const c of req) chunks.push(c);
    let b = {}; try { b = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch {}
    const given = String(b.key || '');
    const ok = (ADMIN_PASSWORD && given === ADMIN_PASSWORD) || apiKeyOk(given);
    if (!ok) return send(res, 401, { error: 'galat key' });
    res.writeHead(200, { 'Content-Type':'application/json', 'Cache-Control':'no-store', 'Set-Cookie':'wa_admin='+encodeURIComponent(makeLoginCookie())+'; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age='+(7*24*60*60) });
    return res.end(JSON.stringify({ ok:true }));
  }
  if (url.pathname === '/logout' && req.method === 'POST') {
    res.writeHead(200, { 'Content-Type':'application/json', 'Cache-Control':'no-store', 'Set-Cookie':'wa_admin=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0' });
    return res.end(JSON.stringify({ ok:true }));
  }
  if (url.pathname === '/health') {
    if (!isAdmin(req)) return send(res, 200, { ok: true, connected, db: !!pool, build: 'db-guard-20261224' }); // bina login sirf itna: server chalu + WhatsApp juda hai ya nahi + session DB hai ya nahi, number/key/session bilkul nahi
    return send(res, 200, { ok: true, connected, db: !!pool, at: new Date().toISOString(), waPhoneLast4: currentWaPhone().slice(-4) || null, socketAgeSec: sockStartedAt ? Math.round(socketAgeMs() / 1000) : null, pairingAt, qrSeen, lastQrAt, lastCloseCode, credsRegistered, lastPairingError });
  }
  // Pairing code bina API key: code sirf WA_PHONE wale WhatsApp me daalne se kaam karta hai,
  // 2 minute me expire ho jata hai, aur connected hone ke baad ye rasta band hai.
  if (url.pathname === '/pair-code' && (req.method === 'GET' || req.method === 'POST')) {
    if (!isAdmin(req)) return send(res, 401, { error: 'pehle login karo' });
    if (pairCodeRateLimited(req)) return send(res, 429, { error: 'bahut zyada koshish, 1 minute baad phir' });
    if (connected) { pairingCode = null; pairingAt = null; return send(res, 409, { connected: true, pairingCode: null }); }
    let pairPhone = '';
    if (req.method === 'POST') { const chunks=[]; for await (const c of req) chunks.push(c); try { pairPhone = String(JSON.parse(Buffer.concat(chunks).toString()||'{}').phone||'').replace(/\D/g,''); } catch {} if (pairPhone.length===10) pairPhone='91'+pairPhone; if (pairPhone && !/^\d{11,15}$/.test(pairPhone)) return send(res,400,{error:'Sahi number daalo, 10 ank wala'}); }
    const code = await ensurePairingCode(pairPhone || undefined);
    if (!code) return send(res, 503, { connected: false, pairingCode: null, error: (!pool && process.env.RENDER) ? lastPairingError : 'code taiyaar nahi, kuch second baad phir' });
    const expiresAt = new Date(new Date(pairingAt).getTime() + PAIR_CODE_TTL_MS).toISOString();
    return send(res, 200, { connected: false, pairingCode: code, pairingAt, expiresAt, validForSeconds: Math.max(0, Math.round((PAIR_CODE_TTL_MS - pairingAgeMs()) / 1000)), waPhoneLast4: currentWaPhone().slice(-4) || null, socketAgeSec: Math.round(socketAgeMs() / 1000) });
  }
  if (!isAdmin(req)) return send(res, 401, { error: 'unauthorized' });
  let body = {};
  if (req.method === 'POST') {
    const chunks = []; for await (const c of req) chunks.push(c);
    try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { return send(res, 400, { error: 'bad json' }); }
  }
  try {
    if (url.pathname === '/admin/status') return send(res, 200, { connected, waPhone: currentWaPhone(), waPhoneLast4: currentWaPhone().slice(-4)||null, db: !!pool, qrSeen, lastCloseCode, credsRegistered, socketAgeSec: sockStartedAt?Math.round(socketAgeMs()/1000):null, at:new Date().toISOString() });
    if (url.pathname === '/admin/phone' && req.method === 'POST') {
      let phone = String(body.phone || '').replace(/\D/g, '');
      if (phone.length===10) phone='91'+phone;
      if (!/^\d{11,15}$/.test(phone)) return send(res, 400, { error: 'Sahi number daalo, 10 ank wala' });
      await saveWaPhoneOverride(phone);
      connected=false; pairingCode=null; pairingAt=null;
      authGeneration++; await kvDeleteAll(false);
      if(process.env.WA_DISABLED!=='1') setTimeout(()=>startWhatsApp(true).catch(e=>console.log('restart fail',e.message)), 300);
      return send(res, 200, { ok:true, waPhone: phone, note:'Number badal gaya. Ab naya pairing code nikalo.' });
    }
    if (url.pathname === '/admin/restart' && req.method === 'POST') { if(process.env.WA_DISABLED!=='1') setTimeout(()=>startWhatsApp(true).catch(e=>console.log('restart fail',e.message)),300); return send(res,200,{ok:true}); }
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

if (require.main === module) {
  server.listen(PORT, () => console.log('HTTP chalu port', PORT));
  loadWaPhoneOverride().finally(()=>{ if (process.env.WA_DISABLED !== '1') startWhatsApp().catch(e => { console.error('FATAL', e); process.exit(1); }); });
}
module.exports = { usePostgresAuthState, kvGet, kvSet, flushWrites, ensurePairingCode, getPool: () => pool };

// ---------- Keep-alive ping (har 10 minute) ----------
// Render free 15 minute me so jata hai. SELF_PING_URL = apna public URL, maslan https://wa-otp.onrender.com/health
// Ye self-ping jagte hue rakhta hai; so jaye to bahari ping (cron-job.org / UptimeRobot free) jagayega — dono lagao.
if (process.env.SELF_PING_URL) {
  setInterval(() => {
    fetch(process.env.SELF_PING_URL).then(r => console.log('ping', r.status)).catch(e => console.log('ping fail', e.message));
  }, 10 * 60 * 1000);
  console.log('Keep-alive ping har 10 minute:', process.env.SELF_PING_URL);
}
