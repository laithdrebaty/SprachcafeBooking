/* ---------------------------------------------------------------------------
   Postgres connection.

   Credentials are never written down here — they come from the environment, so
   the password lives wherever your host keeps secrets. Two shapes are accepted,
   because providers disagree about which they inject:

     a single URL     DATABASE_URL / POSTGRES_URL / POSTGRES_URL_NON_POOLING
     separate pieces  PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE
                      (or the POSTGRES_* spelling of the same five)

   Vercel sets these for you when you add a Postgres integration from the
   Marketplace; locally, export one yourself.

   One pool per process. On a serverless host every warm instance keeps its own
   pool, so it is deliberately small — the provider's pooled connection string
   ("-pooler" on Neon) does the real multiplexing.
   --------------------------------------------------------------------------- */
const { Pool } = require('pg');

const pick = (...names) => {
  for (const n of names) if (process.env[n]) return process.env[n];
  return '';
};

const URL_VAR = pick('DATABASE_URL', 'POSTGRES_URL', 'POSTGRES_URL_NON_POOLING');
const HOST_VAR = pick('PGHOST', 'POSTGRES_HOST');

let config;
if (URL_VAR) {
  config = { connectionString: URL_VAR };
} else if (HOST_VAR) {
  config = {
    host: HOST_VAR,
    port: Number(pick('PGPORT', 'POSTGRES_PORT') || 5432),
    user: pick('PGUSER', 'POSTGRES_USER'),
    password: pick('PGPASSWORD', 'POSTGRES_PASSWORD'),
    database: pick('PGDATABASE', 'POSTGRES_DATABASE')
  };
  /* Hosted Postgres wants TLS; a Postgres on your own machine usually has none.
     PGSSLMODE=disable forces it off, anything else forces it on. */
  const mode = pick('PGSSLMODE', 'POSTGRES_SSL').toLowerCase();
  const local = /^(localhost|127\.0\.0\.1|::1)$/.test(HOST_VAR);
  if (mode ? mode !== 'disable' : !local) config.ssl = true;
} else {
  throw new Error(
    'No database configured. Set DATABASE_URL to a Postgres connection string.\n\n' +
    '  On Vercel this is injected for you when you add a Postgres integration\n' +
    "  from the Marketplace — Neon's free plan is far more than this needs.\n\n" +
    '  Locally:\n' +
    '      DATABASE_URL=postgres://user:password@localhost:5432/garden npm start\n\n' +
    '  Separate PGHOST / PGUSER / PGPASSWORD / PGDATABASE variables work too.\n'
  );
}

const pool = new Pool(Object.assign(config, {
  max: Number(process.env.PG_POOL_MAX) || 3,
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 10000
}));

/* A dropped idle connection must not take the process down with it. */
pool.on('error', e => console.error('Postgres pool error:', e.message));

module.exports = { pool, query: (text, params) => pool.query(text, params) };
