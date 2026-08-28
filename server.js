/* ---------------------------------------------------------------------------
   Garden Gathering — registration server

   Everything the host can change (title, date, place, seat count, password)
   lives in the database and is edited from /admin.html. Environment variables
   only seed the very first run.
   --------------------------------------------------------------------------- */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const openDatabase = require('./db');

const PORT = process.env.PORT || 3000;
const MAX_SEATS = 49;                      // what the courtyard can physically hold

const { db, driver } = openDatabase(process.env.DB_FILE || path.join(__dirname, 'garden.db'));

db.exec(`
  CREATE TABLE IF NOT EXISTS registrations (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    seat_id    INTEGER NOT NULL UNIQUE,
    name       TEXT    NOT NULL,
    contact    TEXT    NOT NULL,
    note       TEXT,
    gender     TEXT    NOT NULL DEFAULT 'x',
    paid       INTEGER NOT NULL DEFAULT 0,
    created_at TEXT    NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);
try { db.exec("ALTER TABLE registrations ADD COLUMN gender TEXT NOT NULL DEFAULT 'x'"); } catch (e) {}
try { db.exec('ALTER TABLE registrations ADD COLUMN paid INTEGER NOT NULL DEFAULT 0'); } catch (e) {}

/* Statements are prepared per call on purpose: Node 22.14's built-in SQLite can
   finalize a long-lived statement behind your back. These queries touch a
   handful of rows, so the cost is nil. */
const all = (sql, ...a) => db.prepare(sql).all(...a);
const one = (sql, ...a) => db.prepare(sql).get(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);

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
  run('INSERT INTO settings (key, value) VALUES (?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, String(v));

Object.entries(DEFAULTS).forEach(([k, v]) => {
  if (!one('SELECT value FROM settings WHERE key = ?', k)) setSetting(k, v);
});

const FIRST_PASSWORD = process.env.ADMIN_PASSWORD || 'garden';
let usingDefaultPassword = false;
if (!one('SELECT value FROM settings WHERE key = ?', 'passwordHash')) {
  setSetting('passwordHash', hashPassword(FIRST_PASSWORD));
  usingDefaultPassword = !process.env.ADMIN_PASSWORD;
}

function settings() {
  const s = {};
  all('SELECT key, value FROM settings').forEach(r => { s[r.key] = r.value; });
  return s;
}
const publicConfig = () => {
  const s = settings();
  return {
    eyebrow: s.eyebrow, title: s.title, when: s.when, where: s.where,
    seatCount: Number(s.seatCount) || 25
  };
};

/* -------------------------------------------------------------- sessions  */
const sessions = new Map();                 // token -> expiry
const SESSION_MS = 8 * 60 * 60 * 1000;
const attempts = new Map();                 // ip -> { n, until }

function cookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(part => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}
function validSession(req) {
  const t = cookies(req).gg_session;
  if (!t) return false;
  const exp = sessions.get(t);
  if (!exp || exp < Date.now()) { sessions.delete(t); return false; }
  return true;
}
function admin(req, res, next) {
  if (validSession(req)) return next();
  if (process.env.ADMIN_KEY && (req.query.key || req.get('x-admin-key')) === process.env.ADMIN_KEY)
    return next();
  res.status(401).json({ error: 'Sign in first.' });
}

/* ----------------------------------------------------------------- pages  */
const candidates = [path.join(__dirname, 'public'), __dirname];
const webRoot = candidates.find(d => fs.existsSync(path.join(d, 'index.html')));

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '8kb' }));
if (webRoot) app.use(express.static(webRoot, { maxAge: '1h' }));

app.get('/admin', (_req, res) => res.redirect('/admin.html'));

app.get('/', (_req, res, next) => {
  if (webRoot) return next();
  res.status(500).type('text/plain').send(
    'index.html is missing.\n\nPut it in either of these places and restart:\n' +
    candidates.map(d => '  ' + path.join(d, 'index.html')).join('\n') + '\n');
});

/* ------------------------------------------------------------ guest side  */
app.get('/api/config', (_req, res) => res.json(publicConfig()));

app.get('/api/seats', (_req, res) =>
  res.json(all('SELECT seat_id AS seatId, name, gender FROM registrations ORDER BY seat_id')));

app.post('/api/register', (req, res) => {
  const seats = publicConfig().seatCount;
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
    run('INSERT INTO registrations (seat_id, name, contact, note, gender) VALUES (?, ?, ?, ?, ?)',
        seatId, name, contact, note, gender);
    res.status(201).json({ seatId, name, gender });
  } catch (e) {
    if (String(e.message).includes('UNIQUE'))
      return res.status(409).json({ error: 'That seat is already taken.' });
    console.error(e);
    res.status(500).json({ error: 'Could not save that.' });
  }
});

/* ------------------------------------------------------------- host side  */
app.post('/api/admin/login', (req, res) => {
  const ip = req.ip || 'local';
  const rec = attempts.get(ip);
  if (rec && rec.until > Date.now())
    return res.status(429).json({ error: 'Too many tries. Wait a few minutes.' });

  if (!verifyPassword(String(req.body?.password || ''), settings().passwordHash)) {
    const n = (rec?.n || 0) + 1;
    attempts.set(ip, { n, until: n >= 6 ? Date.now() + 10 * 60 * 1000 : 0 });
    return res.status(401).json({ error: 'Wrong password.' });
  }
  attempts.delete(ip);

  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, Date.now() + SESSION_MS);
  res.setHeader('Set-Cookie',
    `gg_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}`);
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => {
  sessions.delete(cookies(req).gg_session);
  res.setHeader('Set-Cookie', 'gg_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/admin/session', (req, res) => res.json({ signedIn: validSession(req) }));

app.get('/api/admin/overview', admin, (_req, res) => {
  res.json({
    settings: publicConfig(),
    maxSeats: MAX_SEATS,
    guests: all('SELECT seat_id AS seatId, name, contact, note, gender, paid, ' +
                'created_at AS registeredAt FROM registrations ORDER BY seat_id')
             .map(g => Object.assign({}, g, { paid: !!g.paid }))
  });
});

app.put('/api/admin/settings', admin, (req, res) => {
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

  const highest = one('SELECT MAX(seat_id) AS m FROM registrations')?.m || 0;
  if (seatCount < highest)
    return res.status(409).json({
      error: `Seat ${highest} is taken, so you can't go below ${highest} seats. Free it first.` });

  Object.entries(next).forEach(([k, v]) => setSetting(k, v));
  setSetting('seatCount', seatCount);
  res.json(publicConfig());
});

/* add a guest by hand, or overwrite whoever is in that seat */
app.post('/api/admin/seats/:id', admin, (req, res) => {
  const seats = publicConfig().seatCount;
  const seatId = Number(req.params.id);
  const name = String(req.body?.name || '').trim().slice(0, 28);
  const contact = String(req.body?.contact || '').trim().slice(0, 60);
  const note = String(req.body?.note || '').trim().slice(0, 120);
  const gender = ['m', 'f', 'x'].includes(req.body?.gender) ? req.body.gender : 'x';

  if (!Number.isInteger(seatId) || seatId < 1 || seatId > seats)
    return res.status(400).json({ error: `Seat must be between 1 and ${seats}.` });
  if (name.length < 2) return res.status(400).json({ error: 'Add a name.' });

  run('INSERT INTO registrations (seat_id, name, contact, note, gender) VALUES (?, ?, ?, ?, ?) ' +
      'ON CONFLICT(seat_id) DO UPDATE SET name = excluded.name, contact = excluded.contact, ' +
      'note = excluded.note, gender = excluded.gender',
      seatId, name, contact || '—', note, gender);
  res.json({ seatId, name, gender });
});

/* whether the registration fee has been paid at the institute office.
   Host-only: there is no guest route that can write this. */
app.put('/api/admin/seats/:id/paid', admin, (req, res) => {
  const seatId = Number(req.params.id);
  if (!Number.isInteger(seatId)) return res.status(400).json({ error: 'Which seat?' });
  const paid = req.body?.paid ? 1 : 0;
  if (!run('UPDATE registrations SET paid = ? WHERE seat_id = ?', paid, seatId).changes)
    return res.status(404).json({ error: 'Nobody is in that seat.' });
  res.json({ seatId, paid: !!paid });
});

app.delete('/api/admin/seats/:id', admin, (req, res) =>
  res.json({ freed: run('DELETE FROM registrations WHERE seat_id = ?', Number(req.params.id)).changes }));

app.post('/api/admin/password', admin, (req, res) => {
  if (!verifyPassword(String(req.body?.current || ''), settings().passwordHash))
    return res.status(401).json({ error: 'Current password is wrong.' });
  const next = String(req.body?.next || '');
  if (next.length < 6) return res.status(400).json({ error: 'Use at least 6 characters.' });
  setSetting('passwordHash', hashPassword(next));
  usingDefaultPassword = false;
  res.json({ ok: true });
});

app.get('/api/export', admin, (_req, res) => {
  const rows = all('SELECT seat_id, name, contact, note, gender, paid, created_at FROM registrations ORDER BY seat_id');
  const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = ['seat,name,contact,note,guest,fee_paid,registered_at']
    .concat(rows.map(r => [r.seat_id, r.name, r.contact, r.note,
      { m: 'man', f: 'woman', x: 'unspecified' }[r.gender] || 'unspecified',
      r.paid ? 'paid' : 'not paid',
      r.created_at].map(esc).join(',')))
    .join('\n');
  res.type('text/csv').attachment('guests.csv').send(csv);
});

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

app.listen(PORT, () => {
  const c = publicConfig();
  console.log(`Garden is open on http://localhost:${PORT}  (${c.seatCount} seats, ${driver})`);
  console.log(`Admin panel:  http://localhost:${PORT}/admin.html`);
  console.log(`Serving from: ${webRoot || 'NOWHERE — index.html not found!'}`);
  if (!webRoot) {
    console.log('\nPut index.html in one of these and restart:');
    candidates.forEach(d => console.log('  ' + path.join(d, 'index.html')));
  }
  if (usingDefaultPassword)
    console.log(`\n  Admin password is "${FIRST_PASSWORD}" — change it in the panel before sharing the link.`);
});
