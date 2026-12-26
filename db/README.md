# Database

This workspace (`@network-chat/db`) holds everything about the database:

| File | Purpose |
| --- | --- |
| `index.ts` | Reads `DATABASE_URL` from `.env`, creates the connection pool, explains connection failures |
| `migrate.ts` | Migration runner, as a library (used by the relay at startup) and a CLI |
| `migrations/` | SQL files named `NNN_description.sql`, applied in numeric order |

## Migrations

Applied migrations are recorded in a `schema_migrations` table with a checksum
of each file. The runner works out what is pending without inspecting the
schema, and warns if an applied file was later edited. A PostgreSQL advisory
lock makes sure only one runner applies migrations to a database at a time.

The relay applies pending migrations every time it starts, so you rarely
need the commands below.

### Commands

Run from the project root. They use `DATABASE_URL` from `.env`, or `--url <conn>`.

```bash
npm run migrate:status            # list applied / pending
npm run migrate                   # create the database if missing, then apply pending
npm run migrate -- --to 004       # apply up to and including 004
npm run migrate -- --dry          # show what would run, change nothing
```

### Adding a migration

1. Add the next number, e.g. `010_add_message_reactions.sql`.
2. Write plain SQL without `BEGIN`/`COMMIT`. The runner wraps each file and its
   bookkeeping row in one transaction, so a failure leaves nothing half-applied.
3. **Never edit a migration that has been applied.** Add a new one that changes
   the schema instead.

Databases record each migration by its file name, so don't rename or renumber
existing ones.

### Adopting the runner on a database that already has the tables

`baseline` records migrations as applied **without running their SQL**, for
example after restoring a dump that left out `schema_migrations`:

```bash
npm run migrate:baseline -- --to 009   # mark 001..009 as applied
npm run migrate                        # then apply anything newer
```
