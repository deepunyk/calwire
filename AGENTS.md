# Calwire agent guide

Self-hosted calendar API. Read `docs/how-it-works.md` before changing sync, tokens or webhooks.

- `src/providers/`: Google and Microsoft adapters. Everything provider-specific stays here.
- `src/events.ts`: merges changes into stored events and decides what to announce.
- `src/sync.ts`: claiming, scheduling, windows and push subscriptions.
- `src/routes/`, `src/schemas.ts`: the HTTP API. Schemas also produce the OpenAPI document.
- `dev/fake-providers.ts`: fake providers for tests and the demo. Keep them as awkward as the real ones.

Rules:

- Run `pnpm check` before committing. It needs the test database from `CONTRIBUTING.md`.
- Events, their webhooks and the cursor are saved in one transaction.
- Availability must fail when a calendar's state is unknown, never treat it as free.
- Never log tokens, connect links or full URLs.
- Add migrations to the end of `MIGRATIONS` in `src/db.ts`. Never edit one that was released.
- Say in the README what isn't tested against real accounts.
