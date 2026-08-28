/* ---------------------------------------------------------------------------
   Garden Gathering — registration server

   Everything the host can change (title, date, place, seat count, password)
   lives in the database and is edited from /admin.html. Environment variables
   only seed the very first run.

   All state lives in Postgres — sessions included — so the app is happy on a
   host that gives it no disk and no long-lived process. Nothing is remembered
   in memory between requests.
   --------------------------------------------------------------------------- */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const { query } = require('./db');

const PORT = process.env.PORT || 3000;
const MAX_SEATS = 49;                      // what the courtyard can physically hold
const SESSION_MS = 8 * 60 * 60 * 1000;
const MAX_TRIES = 6;                       // wrong passwords before a time-out
const LOCKOUT_MS = 10 * 60 * 1000;

const all = async (sql, ...a) => (await query(sql, a)).rows;
const one = async (sql, ...a) => (await query(sql, a)).rows[0] || null;
const run = async (sql, ...a) => (await query(sql, a)).rowCount;

/* Express 4 does not catch a rejected promise from a handler, so every async
   route goes through this or a failure would hang the request. */
const ah = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/* ---------------------------------------------------------------- schema  */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS registrations (
    id         SERIAL      PRIMARY KEY,
    seat_id    INTEGER     NOT NULL UNIQUE,
    name       TEXT        NOT NULL,
    contact    TEXT        NOT NULL,
    note       TEXT,
    gender     TEXT        NOT NULL DEFAULT 'x',
    paid       BOOLEAN     NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  ALTER TABLE registrations ADD COLUMN IF NOT EXISTS gender TEXT    NOT NULL DEFAULT 'x';
  ALTER TABLE registrations ADD COLUMN IF NOT EXISTS paid   BOOLEAN NOT NULL DEFAULT FALSE;

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT        PRIMARY KEY,
    expires_at TIMESTAMPTZ NOT NULL
  );
  CREATE TABLE IF NOT EXISTS login_attempts (
    ip    TEXT PRIMARY KEY,
    n     INTEGER NOT NULL DEFAULT 0,
    until TIMESTAMPTZ
  );
`;

/* -------------------------------------------------------------- settings  */
const hashPassword = (pw, salt = crypto.randomBytes(16).toString('hex')) =>
  salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');

function verifyPassword(pw, stored) {
  const [salt, digest] = String(stored || '').split(':');
  if (!salt || !digest) return false;
  const known = Buffer.from(digest, 'hex');
  const given = crypto.scryptSync(pw, salt, 32);
  return known.length === given.length && crypto.timingSafeEqual(known, given);
}

const DEFAULTS = {
  eyebrow:   process.env.EVENT_EYEBROW || 'You are invited',
  title:     process.env.EVENT_TITLE   || 'Garden Gathering',
  when:      process.env.EVENT_WHEN    || 'Friday, 7:00 PM',
  where:     process.env.EVENT_WHERE   || 'The courtyard garden',
  seatCount: String(process.env.SEAT_COUNT || 25)
};
const setSetting = (k, v) =>
  run('INSERT INTO settings (key, value) VALUES ($1, $2) ' +
      'ON CONFLICT (key) DO UPDATE SET value = excluded.value', k, String(v));

async function settings() {
  const s = {};
  (await all('SELECT key, value FROM settings')).forEach(r => { s[r.key] = r.value; });
  return s;
}
async function publicConfig() {
  const s = await settings();
  return {
    eyebrow: s.eyebrow, title: s.title, when: s.when, where: s.where,
    seatCount: Number(s.seatCount) || 25
  };
}

/* The tables are built on first use rather than at import time: a serverless
   cold start should fail a request it can explain, not the whole module. */
const FIRST_PASSWORD = process.env.ADMIN_PASSWORD || 'garden';
let usingDefaultPassword = false;
let readyPromise = null;

function ready() {
  if (!readyPromise) readyPromise = init().catch(e => { readyPromise = null; throw e; });
  return readyPromise;
}

async function init() {
  await query(SCHEMA);
  for (const [k, v] of Object.entries(DEFAULTS))
    await run('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', k, v);

  if (!await one('SELECT value FROM settings WHERE key = $1', 'passwordHash')) {
    await setSetting('passwordHash', hashPassword(FIRST_PASSWORD));
    usingDefaultPassword = !process.env.ADMIN_PASSWORD;
  }
}

/* -------------------------------------------------------------- sessions  */
function cookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(part => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}
async function validSession(req) {
  const t = cookies(req).gg_session;
  if (!t) return false;
  return !!await one('SELECT 1 FROM sessions WHERE token = $1 AND expires_at > now()', t);
}
const admin = ah(async (req, res, next) => {
  if (await validSession(req)) return next();
  if (process.env.ADMIN_KEY && (req.query.key || req.get('x-admin-key')) === process.env.ADMIN_KEY)
    return next();
  res.status(401).json({ error: 'Sign in first.' });
});

/* ----------------------------------------------------------------- pages  */
const candidates = [path.join(__dirname, 'public'), __dirname];
const webRoot = candidates.find(d => fs.existsSync(path.join(d, 'index.html')));

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);              // behind a platform proxy, req.ip is the guest
app.use(express.json({ limit: '8kb' }));
app.use(ah(async (_req, _res, next) => { await ready(); next(); }));
if (webRoot) app.use(express.static(webRoot, { maxAge: '1h' }));

app.get('/admin', (_req, res) => res.redirect('/admin.html'));

app.get('/', (_req, res, next) => {
  if (webRoot) return next();
  res.status(500).type('text/plain').send(
    'index.html is missing.\n\nPut it in either of these places and restart:\n' +
    candidates.map(d => '  ' + path.join(d, 'index.html')).join('\n') + '\n');
});

/* ------------------------------------------------------------ guest side  */
app.get('/api/config', ah(async (_req, res) => res.json(await publicConfig())));

app.get('/api/seats', ah(async (_req, res) =>
  res.json(await all('SELECT seat_id AS "seatId", name, gender FROM registrations ORDER BY seat_id'))));

app.post('/api/register', ah(async (req, res) => {
  const seats = (await publicConfig()).seatCount;
  const seatId = Number(req.body?.seatId);
  const name = String(req.body?.name || '').trim().slice(0, 28);
  const contact = String(req.body?.contact || '').trim().slice(0, 60);
  const note = String(req.body?.note || '').trim().slice(0, 120);
  const gender = ['m', 'f', 'x'].includes(req.body?.gender) ? req.body.gender : 'x';

  if (!Number.isInteger(seatId) || seatId < 1 || seatId > seats)
    return res.status(400).json({ error: 'That seat does not exist.' });
  if (name.length < 2) return res.status(400).json({ error: 'Add a name.' });
  if (!contact) return res.status(400).json({ error: 'Add a phone number or email.' });

  try {
    await run('INSERT INTO registrations (seat_id, name, contact, note, gender) ' +
              'VALUES ($1, $2, $3, $4, $5)', seatId, name, contact, note, gender);
    res.status(201).json({ seatId, name, gender });
  } catch (e) {
    if (e.code === '23505')                // unique_violation — someone was quicker
      return res.status(409).json({ error: 'That seat is already taken.' });
    throw e;
  }
}));

/* ------------------------------------------------------------- host side  */
app.post('/api/admin/login', ah(async (req, res) => {
  const ip = req.ip || 'local';
  const rec = await one('SELECT n, until FROM login_attempts WHERE ip = $1', ip);
  if (rec?.until && new Date(rec.until).getTime() > Date.now())
    return res.status(429).json({ error: 'Too many tries. Wait a few minutes.' });

  if (!verifyPassword(String(req.body?.password || ''), (await settings()).passwordHash)) {
    const n = (rec?.n || 0) + 1;
    await run('INSERT INTO login_attempts (ip, n, until) VALUES ($1, $2, $3) ' +
              'ON CONFLICT (ip) DO UPDATE SET n = excluded.n, until = excluded.until',
              ip, n, n >= MAX_TRIES ? new Date(Date.now() + LOCKOUT_MS) : null);
    return res.status(401).json({ error: 'Wrong password.' });
  }
  await run('DELETE FROM login_attempts WHERE ip = $1', ip);
  await run('DELETE FROM sessions WHERE expires_at < now()');   // tidy as we go

  const token = crypto.randomBytes(24).toString('hex');
  await run('INSERT INTO sessions (token, expires_at) VALUES ($1, $2)',
            token, new Date(Date.now() + SESSION_MS));
  res.setHeader('Set-Cookie',
    `gg_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}` +
    (process.env.NODE_ENV === 'production' ? '; Secure' : ''));
  res.json({ ok: true });
}));

app.post('/api/admin/logout', ah(async (req, res) => {
  await run('DELETE FROM sessions WHERE token = $1', cookies(req).gg_session || '');
  res.setHeader('Set-Cookie', 'gg_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
}));

app.get('/api/admin/session', ah(async (req, res) => res.json({ signedIn: await validSession(req) })));

app.get('/api/admin/overview', admin, ah(async (_req, res) => {
  res.json({
    settings: await publicConfig(),
    maxSeats: MAX_SEATS,
    guests: await all(
      'SELECT seat_id AS "seatId", name, contact, note, gender, paid, ' +
      `to_char(created_at, 'YYYY-MM-DD HH24:MI') AS "registeredAt" ` +
      'FROM registrations ORDER BY seat_id')
  });
}));

app.put('/api/admin/settings', admin, ah(async (req, res) => {
  const b = req.body || {};
  const text = (v, max) => String(v ?? '').trim().slice(0, max);
  const next = {
    eyebrow: text(b.eyebrow, 40),
    title:   text(b.title, 60),
    when:    text(b.when, 60),
    where:   text(b.where, 80)
  };
  if (!next.title) return res.status(400).json({ error: 'The event needs a title.' });

  const seatCount = Number(b.seatCount);
  if (!Number.isInteger(seatCount) || seatCount < 1 || seatCount > MAX_SEATS)
    return res.status(400).json({ error: `Seats must be a whole number from 1 to ${MAX_SEATS}.` });

  const highest = (await one('SELECT MAX(seat_id) AS m FROM registrations'))?.m || 0;
  if (seatCount < highest)
    return res.status(409).json({
      error: `Seat ${highest} is taken, so you can't go below ${highest} seats. Free it first.` });

  for (const [k, v] of Object.entries(next)) await setSetting(k, v);
  await setSetting('seatCount', seatCount);
  res.json(await publicConfig());
}));

/* add a guest by hand, or overwrite whoever is in that seat */
app.post('/api/admin/seats/:id', admin, ah(async (req, res) => {
  const seats = (await publicConfig()).seatCount;
  const seatId = Number(req.params.id);
  const name = String(req.body?.name || '').trim().slice(0, 28);
  const contact = String(req.body?.contact || '').trim().slice(0, 60);
  const note = String(req.body?.note || '').trim().slice(0, 120);
  const gender = ['m', 'f', 'x'].includes(req.body?.gender) ? req.body.gender : 'x';

  if (!Number.isInteger(seatId) || seatId < 1 || seatId > seats)
    return res.status(400).json({ error: `Seat must be between 1 and ${seats}.` });
  if (name.length < 2) return res.status(400).json({ error: 'Add a name.' });

  /* `paid` is deliberately absent from the update: correcting a name must not
     quietly wipe out a fee the office already collected. */
  await run('INSERT INTO registrations (seat_id, name, contact, note, gender) ' +
            'VALUES ($1, $2, $3, $4, $5) ' +
            'ON CONFLICT (seat_id) DO UPDATE SET name = excluded.name, ' +
            'contact = excluded.contact, note = excluded.note, gender = excluded.gender',
            seatId, name, contact || '—', note, gender);
  res.json({ seatId, name, gender });
}));

/* whether the registration fee has been paid at the institute office.
   Host-only: there is no guest route that can write this. */
app.put('/api/admin/seats/:id/paid', admin, ah(async (req, res) => {
  const seatId = Number(req.params.id);
  if (!Number.isInteger(seatId)) return res.status(400).json({ error: 'Which seat?' });
  const paid = !!req.body?.paid;
  if (!await run('UPDATE registrations SET paid = $1 WHERE seat_id = $2', paid, seatId))
    return res.status(404).json({ error: 'Nobody is in that seat.' });
  res.json({ seatId, paid });
}));

app.delete('/api/admin/seats/:id', admin, ah(async (req, res) =>
  res.json({ freed: await run('DELETE FROM registrations WHERE seat_id = $1', Number(req.params.id)) })));

app.post('/api/admin/password', admin, ah(async (req, res) => {
  if (!verifyPassword(String(req.body?.current || ''), (await settings()).passwordHash))
    return res.status(401).json({ error: 'Current password is wrong.' });
  const next = String(req.body?.next || '');
  if (next.length < 6) return res.status(400).json({ error: 'Use at least 6 characters.' });
  await setSetting('passwordHash', hashPassword(next));
  usingDefaultPassword = false;
  res.json({ ok: true });
}));

app.get('/api/export', admin, ah(async (_req, res) => {
  const rows = await all('SELECT seat_id, name, contact, note, gender, paid, ' +
                         `to_char(created_at, 'YYYY-MM-DD HH24:MI') AS created_at ` +
                         'FROM registrations ORDER BY seat_id');
  const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = ['seat,name,contact,note,guest,fee_paid,registered_at']
    .concat(rows.map(r => [r.seat_id, r.name, r.contact, r.note,
      { m: 'man', f: 'woman', x: 'unspecified' }[r.gender] || 'unspecified',
      r.paid ? 'paid' : 'not paid',
      r.created_at].map(esc).join(',')))
    .join('\n');
  res.type('text/csv').attachment('guests.csv').send(csv);
}));

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

/* Started directly it listens; required by a serverless entry point (api/) it
   just hands over the app. */
if (require.main === module) {
  (async () => {
    await ready();
    const c = await publicConfig();
    app.listen(PORT, () => {
      console.log(`Garden is open on http://localhost:${PORT}  (${c.seatCount} seats, postgres)`);
      console.log(`Admin panel:  http://localhost:${PORT}/admin.html`);
      console.log(`Serving from: ${webRoot || 'NOWHERE — index.html not found!'}`);
      if (!webRoot) {
        console.log('\nPut index.html in one of these and restart:');
        candidates.forEach(d => console.log('  ' + path.join(d, 'index.html')));
      }
      if (usingDefaultPassword)
        console.log(`\n  Admin password is "${FIRST_PASSWORD}" — change it in the panel before sharing the link.`);
    });
  })().catch(e => { console.error(String(e.message || e)); process.exit(1); });
}

module.exports = app;
