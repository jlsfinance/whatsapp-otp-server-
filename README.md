# WhatsApp OTP Server — Render Free

Baileys WhatsApp server. Session **Postgres database** me save hota hai, isliye Render restart/redeploy par login nahi udta, pairing dobara nahi lagegi.

## Deploy (sab free, card nahi)
1. Render naya account bot email se (bots.tallyonmob.com wala naya pata, routing rule pehle lagana hoga taaki verify mail aaye).
2. Database: Neon free Postgres (neon.tech) ya Supabase free — connection string `DATABASE_URL` me. **Render ka free Postgres mat lo, 30 din me expire ho jata hai.**
3. Render par New Web Service, is folder ka repo, plan **Free**, region Singapore. `render.yaml` hai to Blueprint se ek jhatke me banega.
4. Env vars: `DATABASE_URL`, `API_KEY` (khud banta hai blueprint me), `WA_PHONE` = OTP bhejne wala number country code ke saath (91XXXXXXXXXX), `SELF_PING_URL` = `https://<service>.onrender.com/health`
5. Deploy ke baad pairing code: `GET /pair-code` (API key nahi chahiye — code sirf `WA_PHONE` wale WhatsApp me daalne se kaam karta hai, 2 minute me expire ho jata hai, connected hone ke baad ye rasta band ho jata hai). Code phone me Linked Devices > Link with phone number instead me daalo. **Ek baar hi lagega**, session DB me save ho jayega.

## Ping — har 10 minute jagaye rakhna
- Server ke andar self-ping laga hai (`SELF_PING_URL`, har 10 minute).
- Bahari ping bhi lagao taaki so jaye to jag jaye: cron-job.org (free) ya UptimeRobot (free) par har 10 minute `https://<service>.onrender.com/health` GET.
- Render free 750 ghante/mahina deta hai; ek service 24x7 chalane me ~730 ghante lagte hain, is account par dusri free service mat chalana warna ghante khatm honge.

## API (x-api-key header zaroori, /health aur /pair-code khule hain)
- `GET /health` — ok + connected
- `GET /pair-code` — pairing code bina API key (sirf 2 minute valid, connected hone par band)
- `GET /status` — connected, user, db
- `POST /send {"phone":"91...","text":"..."}` — message/OTP bhejo
- `POST /pair {"phone":"91..."}` — naya pairing code
- `GET /pair-status` — pairing code dekho (API key ke saath)

## Dhyaan
- Number badalna ho: naya number `POST /pair` se link karo (purana session pehle saaf hoga logout par), website ko kuch nahi badalna.
- Ye official WhatsApp API nahi hai, number restrict/ban ka risk rehta hai. Zyada OTP ek saath mat bhejo.
