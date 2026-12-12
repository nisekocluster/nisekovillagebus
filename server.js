'use strict';
const express  = require('express');
const { Pool } = require('pg');
const jwt      = require('jsonwebtoken');
const cors     = require('cors');
const path     = require('path');
const crypto   = require('crypto');
const fs       = require('fs');
const mailer   = require('./mailer');

const app  = express();
const pool = new Pool({ 
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('railway.internal') ? false : { rejectUnauthorized: false }
});
const JWT_SECRET = process.env.JWT_SECRET;
const PORT       = process.env.PORT || 3000;

if (!JWT_SECRET) throw new Error('Missing env var: JWT_SECRET');
for (const v of ['PASS_SUPERADMIN', 'PASS_STAFF', 'PASS_MOXY', 'PASS_RITZ']) {
  if (!process.env[v]) throw new Error(`Missing env var: ${v}`);
}

// ── Users — credentials loaded exclusively from Railway environment variables ──
//   superadmin → everything (incl. Analytics + Settings)
//   staff      → everything except Analytics + Settings
//   hotel      → only its own hotel (reservations, cancellations, history, trash)
//                and only the staff bookings of its own property (staffProperty)
const USERS = {
  superadmin: { pass: process.env.PASS_SUPERADMIN, role: 'superadmin', label: 'Super Admin',      hotelFilter: null,                   staffProperty: null },
  nvstaff:    { pass: process.env.PASS_STAFF,      role: 'staff',      label: 'NV Staff',         hotelFilter: null,                   staffProperty: null },
  nvmoxy:     { pass: process.env.PASS_MOXY,       role: 'hotel',      label: 'Moxy',             hotelFilter: 'Moxy',                 staffProperty: 'Moxy Staff' },
  nvritz:     { pass: process.env.PASS_RITZ,       role: 'hotel',      label: 'The Ritz-Carlton', hotelFilter: 'Ritz-Carlton Reserve', staffProperty: 'Ritz Carlton Staff' },
};

// ── Middleware ─────────────────────────────────────────────────────────────
app.set('trust proxy', 1);   // Railway proxy → real client IP for rate limiting
app.use(cors());
app.use(express.json());
// ── Site lock (pre-launch) ─────────────────────────────────────────────────
// SITE_PASSWORD set in Railway → visitors only get a "Coming soon" page and cannot
// book, cancel or be tracked. Open /preview and type the password to see the real site.
// SITE_PASSWORD removed → site open to everyone. /admin keeps its own login either way.
const SITE_PASSWORD  = (process.env.SITE_PASSWORD || '').trim();
const PREVIEW_COOKIE = 'nv_preview';
const PREVIEW_DAYS   = 30;
const LOCK_OPEN_PATHS = new Set(['/admin', '/admin/', '/nvbusadmin.html', '/api/auth', '/api/auth/refresh', '/api/health']);

const sha256 = s => crypto.createHash('sha256').update(String(s)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));
// The password is part of the signature: changing it signs every previewer out.
const signPreview = exp => crypto.createHmac('sha256', JWT_SECRET).update(`preview:${exp}:${SITE_PASSWORD}`).digest('hex');

function hasPreview(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)nv_preview=(\d+)\.([a-f0-9]{64})(?:;|$)/);
  return !!m && Number(m[1]) > Date.now() && safeEqual(m[2], signPreview(m[1]));
}

// Background photo of the lock pages: upload coming-soon.jpg to public/.
const LOCK_PHOTO = '/coming-soon.jpg';
LOCK_OPEN_PATHS.add(LOCK_PHOTO);

const lockPage = (title, body) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><meta name="theme-color" content="#0e2d5c"><title>${title}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@400;500&family=DM+Sans:wght@400;500&family=Shippori+Mincho:wght@500&display=swap">
<style>
*{box-sizing:border-box;margin:0}
body{position:relative;display:flex;flex-direction:column;align-items:center;min-height:100vh;min-height:100svh;
  padding:clamp(34px,7vh,65px) 28px clamp(40px,8vh,72px);text-align:center;color:#f8f4ec;
  background:linear-gradient(rgba(14,45,92,.49),rgba(14,45,92,.3) 25%,rgba(14,45,92,.69) 55%,rgba(14,45,92,.79)),url(${LOCK_PHOTO}) 50% 43%/cover no-repeat #0e2d5c;
  font:400 18px/1.6 "DM Sans",system-ui,-apple-system,"Hiragino Sans","Apple SD Gothic Neo","PingFang SC","Noto Sans CJK JP",sans-serif}
body::before{content:"";position:absolute;inset:clamp(12px,2vw,24px);border:1px solid rgba(240,189,105,.35);pointer-events:none}
.brand{font:500 clamp(25px,2vw,29px)/1.3 "Cormorant Garamond",Georgia,serif;letter-spacing:.03em}
main{margin:auto 0;padding-top:clamp(20px,8vh,90px);width:100%;animation:enter 1.2s ease-out both}
.ornament{display:flex;align-items:center;justify-content:center;gap:16px;margin-bottom:clamp(12px,2.6vh,25px);color:#f0bd69}
.ornament::before,.ornament::after{content:"";width:48px;height:1px;background:currentColor;opacity:.65}
.ornament span{width:7px;height:7px;border:1px solid;transform:rotate(45deg)}
h1{font:400 clamp(58px,min(17.4vw,24vh),170px)/1.04 "Cormorant Garamond",Georgia,serif;letter-spacing:-.04em;color:#f0bd69}
@media(min-width:700px){h1{font-size:clamp(76px,min(11.8vw,24vh),170px)}}
.lead{font-size:min(1em,4.5vw);margin-top:clamp(14px,3vh,30px)}
.langs{display:grid;gap:6px;margin-top:clamp(10px,2.4vh,24px);padding:0;list-style:none;font-size:min(17px,4.4vw)}
[lang=ja]{font-size:min(1em,3.9vw);font-family:"Shippori Mincho","Hiragino Mincho ProN",serif;font-weight:500}
form{max-width:340px;margin:24px auto 0;text-align:left}
label{display:block;margin-bottom:6px}
input,button{width:100%;min-height:48px;padding:10px 14px;border:0;border-radius:4px;font:inherit;color:#0e2d5c}
input{background:#fff}
button{margin-top:10px;background:#f0bd69;font-weight:500;cursor:pointer}
button:hover{background:#f7cf8c}
input:focus-visible,button:focus-visible{outline:3px solid #fff;outline-offset:3px}
.err{margin-top:12px;padding:8px 12px;border-radius:4px;background:#fff;color:#a3231a}
@keyframes enter{from{opacity:0;transform:translateY(10px)}}
@media(prefers-reduced-motion:reduce){main{animation:none}}
</style></head><body><p class="brand">Niseko Village Bus</p><main><div class="ornament" aria-hidden="true"><span></span></div>${body}</main></body></html>`;

const SOON_PAGE = lockPage('Coming soon | Niseko Village Bus', `<h1>Coming soon</h1>
<p class="lead">Online reservations are not open yet.</p>
<ul class="langs"><li lang="ja">オンライン予約はまだ開始しておりません。</li><li lang="ko">온라인 예약은 아직 시작되지 않았습니다.</li><li lang="zh-Hans">在线预订尚未开放。</li></ul>`);

const previewForm = err => lockPage('Preview | Niseko Village Bus', `<h1>Preview</h1>
<form method="post" action="/preview"><label for="pw">Password</label>
<input id="pw" name="password" type="password" autocomplete="current-password" required autofocus>
<button type="submit">See the site</button>${err ? `<p class="err" role="alert">${err}</p>` : ''}</form>`);

const _previewFails = new Map();               // failed passwords per IP (in memory only)
setInterval(() => _previewFails.clear(), 15 * 60 * 1000).unref();

app.get('/preview', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!SITE_PASSWORD || hasPreview(req)) return res.redirect('/');
  res.send(previewForm());
});

app.post('/preview', express.urlencoded({ extended: false }), (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!SITE_PASSWORD) return res.redirect('/');
  const ip = req.ip || 'unknown';
  if ((_previewFails.get(ip) || 0) >= 10) return res.status(429).send(previewForm('Too many attempts. Try again in 15 minutes.'));
  if (!safeEqual(String(req.body?.password || '').trim(), SITE_PASSWORD)) {
    _previewFails.set(ip, (_previewFails.get(ip) || 0) + 1);
    return res.status(401).send(previewForm('Wrong password.'));
  }
  const maxAge = PREVIEW_DAYS * 24 * 60 * 60 * 1000;
  const exp = Date.now() + maxAge;
  res.cookie(PREVIEW_COOKIE, `${exp}.${signPreview(exp)}`, { maxAge, httpOnly: true, sameSite: 'lax', secure: req.secure });
  res.redirect(303, '/');
});

// Everything not listed in LOCK_OPEN_PATHS is closed, so new pages/routes are locked by default.
app.use((req, res, next) => {
  if (!SITE_PASSWORD || LOCK_OPEN_PATHS.has(req.path.toLowerCase()) || hasPreview(req)) return next();
  if (req.path.toLowerCase().startsWith('/api/')) {
    if (req.headers.authorization) return requireAuth(req, res, next);   // admin panel
    return res.status(503).json({ error: 'Reservations are not open yet' });
  }
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }).send(SOON_PAGE);
});

app.use(express.static(path.join(__dirname, 'public')));

// ── Auth middleware ────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' });
  try {
    req.user = jwt.verify(header.slice(7), JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
}

function requireSuperadmin(req, res, next) {
  if (req.user.role !== 'superadmin') return res.status(403).json({ error: 'Forbidden' });
  next();
}

// Apply hotel filter to queries — hotel role users only see their hotel
function hotelFilter(req) {
  return req.user.hotelFilter || null;
}

// Adds " AND hotel = $n" for hotel roles (pushes the value into params); '' otherwise
function hotelScope(req, params) {
  const h = hotelFilter(req);
  if (!h) return '';
  params.push(h);
  return ` AND hotel = $${params.length}`;
}

// Reservations scope for hotel roles: guest bookings of its hotel + staff bookings of its property.
// Staff bookings are matched by property only (the pickup hotel may be another one).
function resScope(req, params) {
  const h = hotelFilter(req);
  if (!h) return '';
  params.push(h);
  const hi = params.length;
  params.push(req.user.staffProperty || '');
  return ` AND ((property IS NULL AND hotel = $${hi}) OR property = $${params.length})`;
}

// ── POST /api/auth ─────────────────────────────────────────────────────────
// Token lifetime is slightly longer than the 30-min inactivity limit enforced in the admin;
// while the user is active the admin renews it through /api/auth/refresh.
const TOKEN_TTL = '35m';
function signUser(username, u) {
  return jwt.sign(
    { username, role: u.role, label: u.label, hotelFilter: u.hotelFilter, staffProperty: u.staffProperty },
    JWT_SECRET,
    { expiresIn: TOKEN_TTL }
  );
}

app.post('/api/auth', (req, res) => {
  const { username, password } = req.body;
  const u = USERS[username];
  if (!u || u.pass !== password) return res.status(401).json({ error: 'Invalid credentials' });
  res.json({ token: signUser(username, u), role: u.role, label: u.label, hotelFilter: u.hotelFilter, staffProperty: u.staffProperty });
});

// POST /api/auth/refresh — new token for a still-valid one (user must still exist)
app.post('/api/auth/refresh', requireAuth, (req, res) => {
  const u = USERS[req.user.username];
  if (!u) return res.status(401).json({ error: 'Invalid token' });
  res.json({ token: signUser(req.user.username, u), role: u.role, label: u.label, hotelFilter: u.hotelFilter, staffProperty: u.staffProperty });
});

// ══════════════════════════════════════════════════════════════════════════
// RESERVATIONS
// ══════════════════════════════════════════════════════════════════════════

// GET /api/reservations
app.get('/api/reservations', requireAuth, async (req, res) => {
  try {
    const params = [];
    const scope = resScope(req, params);
    const { rows } = await pool.query(
      `SELECT * FROM reservations WHERE trashed_at IS NULL${scope} ORDER BY created_at DESC`,
      params
    );
    res.json(rows.map(dbToRes));
  } catch (e) { console.error(e.message); res.status(500).json({ error: e.message }); }
});

// POST /api/reservations  (guest app — no auth required)
app.post('/api/reservations', async (req, res) => {
  try {
    const r = req.body;
    const { rows } = await pool.query(
      `INSERT INTO reservations
        (reservation_id, first, last, email, phone, guests, luggage, golf_bags,
         dir, bus, date, hotel, flight, flight_type, notes, status, source,
         created_by, property, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'pending',$16,$17,$18, NOW())
       RETURNING *`,
      [
        r.reservationId || null,
        r.first, r.last, r.email,
        r.phone || null,
        r.guests || null,
        r.luggage || null,
        r.golfBags || null,
        r.dir, r.bus, r.date, r.hotel,
        r.flight || null,
        r.flightType || null,
        r.notes || null,
        r.source || 'guest',
        r.createdBy || null,
        r.property || null,
      ]
    );
    mailer.reservationReceived(rows[0]);
    res.status(201).json(dbToRes(rows[0]));
  } catch (e) { console.error(e.message); res.status(500).json({ error: e.message }); }
});

// PATCH /api/reservations/:id
app.patch('/api/reservations/:id', requireAuth, async (req, res) => {
  try {
    const hotel = hotelFilter(req);
    const r = req.body;
    const sets = [];
    const params = [];

    const allowed = [
      'reservation_id','first','last','email','phone','guests','luggage','golf_bags',
      'dir','bus','date','hotel','flight','flight_type','notes','status','property',
      'cancelled_by','cancelled_at','cancellation_reason','previous_status',
      'reactivated_at','reactivated_by',
    ];
    // Map camelCase from client to snake_case
    const camelToSnake = {
      reservationId:'reservation_id', golfBags:'golf_bags',
      flightType:'flight_type', cancelledBy:'cancelled_by',
      cancelledAt:'cancelled_at', cancellationReason:'cancellation_reason',
      previousStatus:'previous_status', reactivatedAt:'reactivated_at',
      reactivatedBy:'reactivated_by',
    };

    const fieldMap = { ...Object.fromEntries(allowed.map(f => [f,f])), ...camelToSnake };
    for (const [key, val] of Object.entries(r)) {
      const col = fieldMap[key];
      if (!col || key === 'id') continue;
      params.push(val === null ? null : val);
      sets.push(`${col} = $${params.length}`);
    }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update' });

    if (hotel) {
      // Hotel roles: a guest booking stays in their hotel; a staff booking stays in their property
      const cur = await pool.query('SELECT property FROM reservations WHERE id = $1', [req.params.id]);
      const isStaffRow = !!cur.rows[0]?.property;
      if (isStaffRow  && 'property' in r && r.property !== req.user.staffProperty) return res.status(403).json({ error: 'Forbidden' });
      if (!isStaffRow && 'hotel' in r && r.hotel !== hotel) return res.status(403).json({ error: 'Forbidden' });
      if (!isStaffRow && 'property' in r && r.property) return res.status(403).json({ error: 'Forbidden' });
    }
    // Previous status → email only when it really changes
    const before = 'status' in r
      ? (await pool.query('SELECT status FROM reservations WHERE id = $1', [req.params.id])).rows[0]?.status
      : undefined;
    params.push(req.params.id);
    const idIdx = params.length;
    const scope = resScope(req, params);
    const { rows } = await pool.query(
      `UPDATE reservations SET ${sets.join(', ')}, updated_at = NOW()
       WHERE id = $${idIdx}${scope} AND trashed_at IS NULL RETURNING *`,
      params
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const after = rows[0].status;
    if ('status' in r && after !== before) {
      if (after === 'confirmed') mailer.reservationConfirmed(rows[0]);
      if (after === 'cancelled') mailer.reservationCancelled(rows[0]);
    }
    res.json(dbToRes(rows[0]));
  } catch (e) { console.error(e.message); res.status(500).json({ error: e.message }); }
});

// DELETE /api/reservations/:id  → move to trash
app.delete('/api/reservations/:id', requireAuth, async (req, res) => {
  try {
    const params = [req.params.id];
    const scope = resScope(req, params);
    await pool.query(
      `UPDATE reservations SET trashed_at = NOW() WHERE id = $1${scope} AND trashed_at IS NULL`,
      params
    );
    res.json({ ok: true });
  } catch (e) { console.error(e.message); res.status(500).json({ error: e.message }); }
});

// POST /api/reservations/confirm-all  (master only)
app.post('/api/reservations/confirm-all', requireAuth, async (req, res) => {
  try {
    const params = [];
    const scope = resScope(req, params);
    const { rows, rowCount } = await pool.query(
      `UPDATE reservations SET status = 'confirmed', updated_at = NOW()
       WHERE status = 'pending' AND trashed_at IS NULL${scope} RETURNING *`,
      params
    );
    rows.forEach(mailer.reservationConfirmed);
    res.json({ confirmed: rowCount });
  } catch (e) { console.error(e.message); res.status(500).json({ error: e.message }); }
});

// DELETE /api/reservations  → delete all (master only, used in settings)
app.delete('/api/reservations', requireAuth, requireSuperadmin, async (req, res) => {
  try {
    await pool.query(`UPDATE reservations SET trashed_at = NOW() WHERE trashed_at IS NULL`);
    res.json({ ok: true });
  } catch (e) { console.error(e.message); res.status(500).json({ error: e.message }); }
});

// ══════════════════════════════════════════════════════════════════════════
// CANCELLATIONS
// ══════════════════════════════════════════════════════════════════════════

// GET /api/cancellations
app.get('/api/cancellations', requireAuth, async (req, res) => {
  try {
    const hotel = hotelFilter(req);
    const conditions = ['trashed_at IS NULL'];
    const params = [];
    if (hotel) { params.push(hotel); conditions.push(`hotel = $${params.length}`); }
    const { rows } = await pool.query(
      `SELECT * FROM cancellations WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC`,
      params
    );
    res.json(rows.map(dbToCancel));
  } catch (e) { console.error(e.message); res.status(500).json({ error: e.message }); }
});

// POST /api/cancellations  (guest app — no auth required)
app.post('/api/cancellations', async (req, res) => {
  try {
    const r = req.body;
    const { rows } = await pool.query(
      `INSERT INTO cancellations (ref, first, last, email, date, hotel, reason, status, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'pending', NOW()) RETURNING *`,
      [r.ref, r.first, r.last, r.email, r.date, r.hotel || null, r.reason || null]
    );
    mailer.cancellationRequested(rows[0]);
    res.status(201).json(dbToCancel(rows[0]));
  } catch (e) { console.error(e.message); res.status(500).json({ error: e.message }); }
});

// PATCH /api/cancellations/:id
app.patch('/api/cancellations/:id', requireAuth, async (req, res) => {
  try {
    const r = req.body;
    const sets = [];
    const params = [];
    const allowed = { status:'status', resolvedAt:'resolved_at', rejectedAt:'rejected_at' };
    for (const [key, col] of Object.entries(allowed)) {
      if (key in r) { params.push(r[key]); sets.push(`${col} = $${params.length}`); }
    }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update' });
    params.push(req.params.id);
    const idIdx = params.length;
    const scope = hotelScope(req, params);
    const { rows } = await pool.query(
      `UPDATE cancellations SET ${sets.join(', ')} WHERE id = $${idIdx}${scope} AND trashed_at IS NULL RETURNING *`,
      params
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(dbToCancel(rows[0]));
  } catch (e) { console.error(e.message); res.status(500).json({ error: e.message }); }
});

// DELETE /api/cancellations/:id  → move to trash
app.delete('/api/cancellations/:id', requireAuth, async (req, res) => {
  try {
    const params = [req.params.id];
    const scope = hotelScope(req, params);
    await pool.query(
      `UPDATE cancellations SET trashed_at = NOW() WHERE id = $1${scope} AND trashed_at IS NULL`,
      params
    );
    res.json({ ok: true });
  } catch (e) { console.error(e.message); res.status(500).json({ error: e.message }); }
});

// DELETE /api/cancellations  → delete all (master only)
app.delete('/api/cancellations', requireAuth, requireSuperadmin, async (req, res) => {
  try {
    await pool.query(`UPDATE cancellations SET trashed_at = NOW() WHERE trashed_at IS NULL`);
    res.json({ ok: true });
  } catch (e) { console.error(e.message); res.status(500).json({ error: e.message }); }
});

// ══════════════════════════════════════════════════════════════════════════
// TRASH
// ══════════════════════════════════════════════════════════════════════════

// GET /api/trash
app.get('/api/trash', requireAuth, async (req, res) => {
  try {
    const rParams = [], cParams = [];
    const rScope = resScope(req, rParams);
    const cScope = hotelScope(req, cParams);
    const [res1, can1] = await Promise.all([
      pool.query(`SELECT *, 'reservation' AS _trash_type FROM reservations WHERE trashed_at IS NOT NULL${rScope} ORDER BY trashed_at DESC`, rParams),
      pool.query(`SELECT *, 'cancellation' AS _trash_type FROM cancellations WHERE trashed_at IS NOT NULL${cScope} ORDER BY trashed_at DESC`, cParams),
    ]);
    const items = [
      ...res1.rows.map(r => ({ ...dbToRes(r), _trashType: 'reservation', _trashedAt: r.trashed_at })),
      ...can1.rows.map(r => ({ ...dbToCancel(r), _trashType: 'cancellation', _trashedAt: r.trashed_at })),
    ].sort((a, b) => new Date(b._trashedAt) - new Date(a._trashedAt));
    res.json(items);
  } catch (e) { console.error(e.message); res.status(500).json({ error: e.message }); }
});

// POST /api/trash/:id/restore
app.post('/api/trash/:id/restore', requireAuth, async (req, res) => {
  try {
    const { type } = req.body; // 'reservation' | 'cancellation'
    const table = type === 'cancellation' ? 'cancellations' : 'reservations';
    const params = [req.params.id];
    const scope = table === 'reservations' ? resScope(req, params) : hotelScope(req, params);
    const { rows } = await pool.query(
      `UPDATE ${table} SET trashed_at = NULL WHERE id = $1${scope} RETURNING *`,
      params
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (e) { console.error(e.message); res.status(500).json({ error: e.message }); }
});

// DELETE /api/trash/:id  → permanent delete
app.delete('/api/trash/:id', requireAuth, async (req, res) => {
  try {
    const { type } = req.body;
    const table = type === 'cancellation' ? 'cancellations' : 'reservations';
    const params = [req.params.id];
    const scope = table === 'reservations' ? resScope(req, params) : hotelScope(req, params);
    await pool.query(`DELETE FROM ${table} WHERE id = $1${scope} AND trashed_at IS NOT NULL`, params);
    res.json({ ok: true });
  } catch (e) { console.error(e.message); res.status(500).json({ error: e.message }); }
});

// DELETE /api/trash  → empty trash
app.delete('/api/trash', requireAuth, async (req, res) => {
  try {
    const rParams = [], cParams = [];
    const rScope = resScope(req, rParams);
    const cScope = hotelScope(req, cParams);
    await Promise.all([
      pool.query(`DELETE FROM reservations WHERE trashed_at IS NOT NULL${rScope}`, rParams),
      pool.query(`DELETE FROM cancellations WHERE trashed_at IS NOT NULL${cScope}`, cParams),
    ]);
    res.json({ ok: true });
  } catch (e) { console.error(e.message); res.status(500).json({ error: e.message }); }
});

// ══════════════════════════════════════════════════════════════════════════
// ANALYTICS (simple — no cookies, no IPs stored)
// ══════════════════════════════════════════════════════════════════════════
const ANALYTICS_SQL = `
  CREATE TABLE IF NOT EXISTS analytics_events (
    id         SERIAL PRIMARY KEY,
    event      TEXT NOT NULL,
    lang       TEXT,
    device     TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS analytics_events_created_idx ON analytics_events (created_at);
`;

const TRACK_EVENTS  = new Set(['visit', 'book_click', 'form_start']);
const TRACK_LANGS   = new Set(['en', 'ja', 'ko', 'zh']);
const TRACK_DEVICES = new Set(['mobile', 'tablet', 'desktop']);
const _trackHits    = new Map();               // simple per-IP rate limit (in memory only)
setInterval(() => _trackHits.clear(), 60 * 1000).unref();

// POST /api/track  (guest app — no auth required)
app.post('/api/track', async (req, res) => {
  const ip = req.ip || 'unknown';
  const hits = (_trackHits.get(ip) || 0) + 1;
  _trackHits.set(ip, hits);
  if (hits > 30) return res.status(429).end();
  const { event, lang, device } = req.body || {};
  if (!TRACK_EVENTS.has(event)) return res.status(400).end();
  try {
    await pool.query(
      `INSERT INTO analytics_events (event, lang, device) VALUES ($1, $2, $3)`,
      [event, TRACK_LANGS.has(lang) ? lang : null, TRACK_DEVICES.has(device) ? device : null]
    );
    res.status(204).end();
  } catch (e) { console.error(e.message); res.status(500).end(); }
});

// GET /api/analytics?days=30  (master only)
app.get('/api/analytics', requireAuth, requireSuperadmin, async (req, res) => {
  try {
    const days  = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 365);
    const jst   = new Date(Date.now() + 9 * 3600 * 1000);
    const to    = jst.toISOString().slice(0, 10);
    const fromD = new Date(Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate() - (days - 1)));
    const from  = fromD.toISOString().slice(0, 10);

    const day      = col => `(${col}::timestamptz AT TIME ZONE 'Asia/Tokyo')::date`;
    const pax      = `COALESCE(SUM(CASE WHEN guests::text ~ '^[0-9]+$' THEN guests::text::int ELSE 0 END), 0)::int`;
    const evWhere  = `${day('created_at')} >= $1::date`;
    const resWhere = `trashed_at IS NULL AND ${day('created_at')} >= $1::date`;
    const q = sql => pool.query(sql, [from]).then(r => r.rows);

    const [visitsDaily, bookingsDaily, events, langs, devices, hotels, buses, sources, cancelReq, cancelled] = await Promise.all([
      q(`SELECT to_char(${day('created_at')}, 'YYYY-MM-DD') AS day, COUNT(*)::int AS n FROM analytics_events WHERE event = 'visit' AND ${evWhere} GROUP BY 1`),
      q(`SELECT to_char(${day('created_at')}, 'YYYY-MM-DD') AS day, COUNT(*)::int AS n FROM reservations WHERE ${resWhere} GROUP BY 1`),
      q(`SELECT event AS key, COUNT(*)::int AS n FROM analytics_events WHERE ${evWhere} GROUP BY 1`),
      q(`SELECT COALESCE(lang, 'unknown') AS key, COUNT(*)::int AS n FROM analytics_events WHERE event = 'visit' AND ${evWhere} GROUP BY 1 ORDER BY 2 DESC`),
      q(`SELECT COALESCE(device, 'unknown') AS key, COUNT(*)::int AS n FROM analytics_events WHERE event = 'visit' AND ${evWhere} GROUP BY 1 ORDER BY 2 DESC`),
      q(`SELECT COALESCE(hotel, 'Unknown') AS key, COUNT(*)::int AS n, ${pax} AS pax FROM reservations WHERE ${resWhere} GROUP BY 1 ORDER BY 2 DESC`),
      q(`SELECT COALESCE(bus, 'Unknown') AS key, COUNT(*)::int AS n, ${pax} AS pax FROM reservations WHERE ${resWhere} GROUP BY 1 ORDER BY 2 DESC`),
      q(`SELECT COALESCE(source, 'guest') AS key, COUNT(*)::int AS n FROM reservations WHERE ${resWhere} GROUP BY 1`),
      q(`SELECT COUNT(*)::int AS n FROM cancellations WHERE ${resWhere}`),
      q(`SELECT COUNT(*)::int AS n FROM reservations WHERE ${resWhere} AND status = 'cancelled'`),
    ]);

    const ev   = Object.fromEntries(events.map(r => [r.key, r.n]));
    const src  = Object.fromEntries(sources.map(r => [r.key, r.n]));
    const vMap = Object.fromEntries(visitsDaily.map(r => [r.day, r.n]));
    const bMap = Object.fromEntries(bookingsDaily.map(r => [r.day, r.n]));
    const daily = [];
    for (let i = 0; i < days; i++) {
      const d = new Date(fromD.getTime() + i * 86400000).toISOString().slice(0, 10);
      daily.push({ day: d, visits: vMap[d] || 0, bookings: bMap[d] || 0 });
    }

    res.json({
      days, from, to, daily,
      totals: {
        visits:         ev.visit || 0,
        bookClicks:     ev.book_click || 0,
        formStarts:     ev.form_start || 0,
        bookings:       bookingsDaily.reduce((a, r) => a + r.n, 0),
        guestBookings:  src.guest || 0,
        staffBookings:  src.admin || 0,
        pax:            hotels.reduce((a, r) => a + r.pax, 0),
        cancelRequests: cancelReq[0].n,
        cancelled:      cancelled[0].n,
      },
      langs, devices, hotels, buses,
    });
  } catch (e) { console.error(e.message); res.status(500).json({ error: e.message }); }
});

// ── Mappers: DB row → JS object (snake_case → camelCase) ──────────────────
function dbToRes(r) {
  return {
    id:                 r.id,
    reservationId:      r.reservation_id,
    first:              r.first,
    last:               r.last,
    email:              r.email,
    phone:              r.phone,
    guests:             r.guests,
    luggage:            r.luggage,
    golfBags:           r.golf_bags,
    dir:                r.dir,
    bus:                r.bus,
    date:               r.date,
    hotel:              r.hotel,
    flight:             r.flight,
    flightType:         r.flight_type,
    notes:              r.notes,
    status:             r.status,
    source:             r.source,
    createdBy:          r.created_by,
    property:           r.property,
    cancelledBy:        r.cancelled_by,
    cancelledAt:        r.cancelled_at,
    cancellationReason: r.cancellation_reason,
    previousStatus:     r.previous_status,
    reactivatedAt:      r.reactivated_at,
    reactivatedBy:      r.reactivated_by,
    createdAt:          r.created_at,
    updatedAt:          r.updated_at,
  };
}

function dbToCancel(r) {
  return {
    id:         r.id,
    ref:        r.ref,
    first:      r.first,
    last:       r.last,
    email:      r.email,
    date:       r.date,
    hotel:      r.hotel,
    reason:     r.reason,
    notes:      r.notes,
    status:     r.status,
    resolvedAt: r.resolved_at,
    rejectedAt: r.rejected_at,
    createdAt:  r.created_at,
  };
}

// ── Health check ───────────────────────────────────────────────────────────
app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Clean URLs ────────────────────────────────────────────────────────────
app.get('/',      (req, res) => res.sendFile(path.join(__dirname, 'public', 'nisekovillagebus.html')));
app.get('/staff', (req, res) => res.sendFile(path.join(__dirname, 'public', 'staff.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'nvbusadmin.html'), err => {
  if (err) { console.error('admin sendFile:', err.message); res.status(err.status || 500).end(); }
}));

// ── Fallback ──────────────────────────────────────────────────────────────
app.get('*', (req, res) => {
  if (req.path.startsWith('/api')) return res.status(404).json({ error: 'Not found' });
  res.status(404).send('Not found');
});

// ── Startup: make sure all tables exist, then start listening ─────────────
// schema.sql only uses CREATE ... IF NOT EXISTS → safe to run on every boot,
// never deletes or changes existing data.
async function initDb() {
  const schemaPath = path.join(__dirname, 'schema.sql');
  if (fs.existsSync(schemaPath)) {
    await pool.query(fs.readFileSync(schemaPath, 'utf8'));
    console.log('Schema OK');
  } else {
    console.warn('schema.sql not found next to server.js — skipping table creation');
  }
  await pool.query(ANALYTICS_SQL);
  console.log('Analytics table OK');
}

initDb()
  .catch(e => console.error('DB init error:', e.message))
  .finally(() => app.listen(PORT, () => console.log(`NVBus API running on port ${PORT} — site ${SITE_PASSWORD ? 'LOCKED (SITE_PASSWORD set)' : 'OPEN to everyone'}`)));
