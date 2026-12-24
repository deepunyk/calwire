# Calwire agent guide

Self-hosted calendar API. Read `docs/how-it-works.md` before changing sync, tokens or webhooks.

- `src/providers/`: Google and Microsoft adapters. Everything provider-specific stays here.
- `src/events.ts`: merges changes into stored events and decides what to announce.
- `src/sync.ts`: claiming, scheduling, windows and push subscriptions.
- `src/routes/`, `src/schemas.ts`: the HTTP API. Schemas also produce the OpenAPI document.
- `dev/fake-providers.ts`: fake providers for tests and the demo. Keep them as awkward as the real ones.
- `docs/agent-setup.md`: a runbook other people's agents follow to host Calwire. `deploy/`, `render.yaml` and `railway.json` belong to it.
- `site/`: the public page. Its setup prompt, limits and prices must match the docs.

Rules:

- Run `pnpm check` before committing. It needs the test database from `CONTRIBUTING.md`.
- Events, their webhooks and the cursor are saved in one transaction.
- Availability must fail when a calendar's state is unknown, never treat it as free.
- Never log tokens, connect links or full URLs.
- Add migrations to the end of `MIGRATIONS` in `src/db.ts`. Never edit one that was released.
- Public pages list what Calwire can't do. They don't mention its age or test status, and never claim testing or usage that didn't happen.
- When setup, settings or `/v1/status` change, update `docs/agent-setup.md` and `docs/self-hosting.md` too.
