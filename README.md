# Garden Gathering

A registration page shaped like your courtyard. Guests orbit the garden, hover a bench,
and tap the seat they want. A figure appears sitting on that seat with their name above
it — blue, pink or olive depending on what they pick — so the bench visibly fills up as
people register.

No Blender, no GLB, no 3D assets. The walls, floor, tree, benches, canopy, lanterns and
planters are all generated in code, so the whole thing is one HTML file plus a small server.

```
garden/
├─ public/
│  ├─ index.html      the courtyard + the form
│  ├─ admin.html      the host panel
│  ├─ GLTFLoader.js   reads the .glb (vendored, so there's no extra CDN to trust)
│  └─ lego_figure.glb the minifigure model every guest is cloned from
├─ server.js           Express: serve the page, store registrations
├─ db.js               the Postgres connection pool
├─ api/index.js        entry point for serverless hosts (Vercel)
├─ vercel.json         routes every request to the Express app
├─ import-sqlite.js    one-shot import from an old garden.db
└─ package.json
```

## Run it

```bash
npm install        # or pnpm install
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/garden
npm start          # http://localhost:3000
```

Needs **Node 22.13 or newer** and a **Postgres database** it can reach. Nothing here
compiles, so there is no C++ toolchain to install and nothing that can fail to build on
Windows. Check with `node -v`.

The tables are created on first use, so an empty database is all you have to provide.
State lives entirely in Postgres — registrations, event settings, and host sessions —
which is what lets the same code run on a host that keeps no disk and no long-lived
process between requests.

Coming from the SQLite version? `node import-sqlite.js` copies an old `garden.db`
across. It only reads that file, skips seats already taken in Postgres, and never
copies the password hash.

Open `public/index.html` directly in a browser and it still works — it just runs in
**preview mode** with nothing saved, which is handy while you tune the scene.

## The host panel

Open **http://localhost:3000/admin.html** and sign in. First run, the password is
`garden` unless you set `ADMIN_PASSWORD` — the startup log tells you which. Change it in
the panel; it's stored salted and hashed (scrypt), never in plain text.

From there you can edit the wording guests see (the line above the title, the title, when,
where), change the seat count, see everyone who registered with their contact details,
free a seat, seat someone by hand, and download the CSV. All of it is stored in the
database and takes effect on the next page load — no restart, no redeploy.

Sessions last 8 hours and are cleared when the server restarts. Six wrong passwords locks
that address out for ten minutes.

Environment variables still exist, but only to seed the **first** run of a fresh database:
`EVENT_EYEBROW`, `EVENT_TITLE`, `EVENT_WHEN`, `EVENT_WHERE`, `SEAT_COUNT`,
`ADMIN_PASSWORD`. After that the panel is the source of truth. `ADMIN_KEY`, if set, still
works as a query parameter for scripting the export.

### Seats The benches redistribute themselves along
the walls in proportion to wall length, tightening the spacing as the number climbs.
The courtyard holds **49** seats before it runs out of wall; past that, seats are
dropped rather than stacked on top of each other. Under about 30 the benches stay
comfortably spaced along the three walls, and the second row only appears above 36.

## Your guest list

```
http://localhost:3000/api/export?key=YOUR_ADMIN_KEY     → guests.csv
DELETE /api/seats/12?key=YOUR_ADMIN_KEY                 → free up seat 12
```

The CSV has seat, name, contact, note, guest (man / woman / unspecified), whether the
fee is paid, and timestamp. Double-booking is impossible —
`seat_id` is UNIQUE in the database, so if two people tap seat 12 at the same moment,
the second one gets "someone just took that seat" and picks another. The page also
re-checks every 12 seconds, so open seats disappear live while guests are browsing.

## If it won't start

**"No database configured"** — `DATABASE_URL` isn't set. Locally that's your own
Postgres; on a host it's whatever the database integration injected. `POSTGRES_URL`
works too, since some providers use that name.

**`ECONNREFUSED` / `password authentication failed`** — the connection string is wrong
or Postgres isn't running. Check the host, port, user, and database name in
`DATABASE_URL`; the database itself must already exist, though its tables need not.

**"Cannot GET /"** — the server is running but can't find `index.html`. It looks in
`public\index.html` first, then next to `server.js`. Put the file in either one and
restart; the startup log prints which folder it ended up serving from.

**"The server does not support SSL connections"**, or the reverse, a complaint that SSL
is required — hosted Postgres wants TLS and a local one usually doesn't. Add or drop
`?sslmode=require` at the end of `DATABASE_URL`.

**Guests appear as blocky figures instead of minifigures** — `lego_figure.glb` or
`GLTFLoader.js` didn't load. Both must sit next to `index.html`. Open the browser console
to see which one 404'd. The page deliberately keeps working either way.

## Hosting

Because nothing is kept on disk or in memory, this runs both on a normal server and on a
serverless host.

**Vercel.** `api/index.js` and `vercel.json` are already here: every request is rewritten
to the Express app. Add a Postgres integration from the Vercel Marketplace — Neon's free
plan needs no card and dwarfs a 49-seat event — and Vercel injects the connection string
into the project for you. Set `ADMIN_PASSWORD` in the project's environment variables
before sharing the link.

One thing to check first: Vercel's **Hobby plan is for non-commercial use only**, and
they count a site built or run for a business as commercial. If this is for a paying
institute, that reading points at the Pro plan.

**A normal server** — Render, Railway, Fly.io. `npm start` as-is, no volume needed now
that state lives in Postgres; point `DATABASE_URL` at the same Neon database. Set the
Node version to 22.13 or newer in the host's settings.

Either way, put the site behind HTTPS before sharing the link, since guests are typing
their phone numbers into it.

## Tuning the scene

Everything lives in `public/index.html`:

| What | Where |
|---|---|
| Courtyard size and wall height | `const YARD` |
| Where benches can go | `const SEGMENTS` — each is a centre point, a facing angle, and a usable length |
| Seat width and bench proportions | `SEAT_W`, `SEAT_W_MIN`, `BENCH_D`, `BENCH_H` |
| Tree position and size | the `buildTree(x, z, scale)` calls |
| Wall, paving and wood colours | the `limestoneCanvas` / `pavingCanvas` / `woodCanvas` functions |
| Canopy, lanterns, pots, trellises | `buildPergola(cx, cz, width, depth)`, `buildLantern`, `buildPots`, `buildTrellis` |
| Shirt colours and figure size | `SHIRT_HEX`, `TROUSER_HEX`, `SIT_HEIGHT` |
| How the model is posed | `prepareLego` — hinge angles for the legs and arms live there |
| Fallback figure (no .glb) | `buildSitter` |
| Front wall height and its fade | `buildCourtyard`, plus the `frontWall` block in `frame()` |
| Opening camera move | the `orbit` object and the `intro` block in `frame()` |

Angles in `SEGMENTS` are the direction a bench faces: `0` faces the camera (+z),
`Math.PI/2` faces right (+x), `-Math.PI/2` faces left, `Math.PI` faces the back wall.

## If you do want photoreal later

Model the courtyard in Blender, export GLB, load it with `GLTFLoader` — but keep the
seats generated in code and place them on top of the imported mesh. The moment seats
live inside the GLB, changing the count means re-exporting, and each seat still has to
be found by node name to be clickable. Scenery from Blender, seats from code.
