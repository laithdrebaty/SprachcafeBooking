/* ---------------------------------------------------------------------------
   Database driver picker.

   Node 22.13+ ships SQLite in the runtime itself, so there is nothing to
   compile and nothing that can fail to build on Windows. If you are on an
   older Node, this falls back to better-sqlite3 when it happens to be
   installed. Same SQL either way.
   --------------------------------------------------------------------------- */
module.exports = function openDatabase(file) {
  // Node's SQLite is still marked experimental; the warning is noise, not a problem.
  const warn = process.emitWarning;
  process.emitWarning = (msg, ...rest) =>
    (String(msg).includes('SQLite is an experimental feature') ? undefined : warn.call(process, msg, ...rest));

  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = WAL');
    return { db, driver: 'node:sqlite (built in)' };
  } catch (e) { /* older Node — try the native package instead */ }

  try {
    const Database = require('better-sqlite3');
    const db = new Database(file);
    db.exec('PRAGMA journal_mode = WAL');
    return { db, driver: 'better-sqlite3' };
  } catch (e) {
    console.error(`
No SQLite available.

  Your Node is ${process.version}. The easiest fix is to upgrade to Node 22.13
  or newer, which has SQLite built in — then this project needs no native
  build at all.

  If you would rather stay on this version:
      npm install better-sqlite3
      (with pnpm: pnpm install better-sqlite3 && pnpm approve-builds)
`);
    process.exit(1);
  }
};
