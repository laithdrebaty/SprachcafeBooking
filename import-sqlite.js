/* ---------------------------------------------------------------------------
   One-shot import of an old garden.db (SQLite) into Postgres.

       DATABASE_URL=postgres://... node import-sqlite.js [path-to-garden.db]

   Safe to run twice: seats that already exist in Postgres are left alone, and
   nothing is ever deleted. The old file is only read.
   --------------------------------------------------------------------------- */
const path = require('path');
const fs = require('fs');
const { query, pool } = require('./db');

const file = process.argv[2] || path.join(__dirname, 'garden.db');

/* Node's SQLite is still marked experimental; the warning is noise here. */
const warn = process.emitWarning;
process.emitWarning = (msg, ...rest) =>
  (String(msg).includes('SQLite is an experimental feature') ? undefined : warn.call(process, msg, ...rest));

(async () => {
  if (!fs.existsSync(file)) {
    console.error(`No such file: ${file}`);
    process.exit(1);
  }

  const { DatabaseSync } = require('node:sqlite');
  const old = new DatabaseSync(file);

  const columns = old.prepare('PRAGMA table_info(registrations)').all().map(c => c.name);
  const hasPaid = columns.includes('paid');
  const guests = old.prepare(
    `SELECT seat_id, name, contact, note, gender, ${hasPaid ? 'paid' : '0 AS paid'}, created_at
       FROM registrations ORDER BY seat_id`).all();

  let added = 0, skipped = 0;
  for (const g of guests) {
    const r = await query(
      `INSERT INTO registrations (seat_id, name, contact, note, gender, paid, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, now()))
       ON CONFLICT (seat_id) DO NOTHING`,
      [g.seat_id, g.name, g.contact, g.note, g.gender || 'x', !!g.paid, g.created_at || null]);
    r.rowCount ? added++ : skipped++;
  }

  /* Settings come across too, but never the password hash — set that fresh. */
  let settings = 0;
  for (const s of old.prepare('SELECT key, value FROM settings').all()) {
    if (s.key === 'passwordHash') continue;
    const r = await query(
      'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [s.key, s.value]);
    settings += r.rowCount;
  }

  console.log(`Imported ${added} guest${added === 1 ? '' : 's'} from ${path.basename(file)}` +
              (skipped ? `, left ${skipped} already-taken seat${skipped === 1 ? '' : 's'} alone` : '') +
              (settings ? `, plus ${settings} setting${settings === 1 ? '' : 's'}` : '') + '.');
  console.log('The admin password was not copied — sign in with ADMIN_PASSWORD (or "garden") and change it.');

  await pool.end();
})().catch(e => { console.error(String(e.message || e)); process.exit(1); });
