# Contributing

You need Node.js 22.18 or newer, pnpm and Docker.

```bash
pnpm install
docker run -d --name calwire-test-pg -e POSTGRES_PASSWORD=calwire -p 127.0.0.1:55439:5432 postgres:17
pnpm check   # types, lint and tests
```

The tests start the real server on its own database and talk to fake Google and Microsoft servers in `dev/fake-providers.ts`. If you find that a provider behaves differently, change the fake first so that a test fails, then fix the code.

Useful places to help: trying Calwire with real accounts, iCloud and CalDAV, and creating recurring events.

Please report security problems privately through GitHub's **Report a vulnerability** button.
