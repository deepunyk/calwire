# Calwire

[Website](https://deepunyk.github.io/calwire/) · [Self-hosting guide](docs/self-hosting.md)

Add Google and Outlook calendars to your product. Self-hosted, no per-account fees, and your users' calendar data stays on your servers.

Calwire is an open-source alternative to calendar APIs like Cronofy and Nylas. You run it next to your app, and it gives you one HTTP API to:

- **Connect** a user's Google or Outlook calendar with a link
- **Read, create, update and delete** events in one format
- **Find times** when several people are free, across both providers
- **Get webhooks** when something changes in a calendar

It is one Node.js service and a Postgres database.

> **Status: early.** Calwire is tested against simulated Google and Microsoft servers, and has not been run against real accounts yet. The own-server install is tested; the Railway and Render steps have not been tried end to end. If you try it, please [open an issue](https://github.com/deepunyk/calwire/issues) with what you find.

## Try it without credentials

```bash
git clone https://github.com/deepunyk/calwire && cd calwire
docker compose -f compose.demo.yaml up
```

This starts Calwire with two fake users, one on Google and one on Outlook, and prints a request that finds when both are free. The API docs are at http://127.0.0.1:3000/docs.

## Host it

**With an AI agent:** paste this into Claude Code, Codex or a similar agent. It only needs you for signing in, paying and approving.

```text
Set up Calwire for me by following this guide exactly:
https://raw.githubusercontent.com/deepunyk/calwire/main/docs/agent-setup.md
Host it on Railway. Connect Google and Outlook calendars.
Do everything you can yourself. Only stop when I have to sign in, pay or approve something.
```

**By clicking:** [deploy to Render](https://render.com/deploy?repo=https://github.com/deepunyk/calwire).

**On your own server:** `sudo bash setup-server.sh calendars.example.com` installs everything, with HTTPS.

The [self-hosting guide](docs/self-hosting.md) covers all three, with costs, backups and updates. It's written for people who don't code.

## Use it

Create a link and send your user to it:

```bash
curl https://calendars.example.com/v1/connect-links \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"user_id": "42", "provider": "google", "redirect_url": "https://app.example.com/settings"}'
```

`user_id` is your own ID for the user. They come back to `redirect_url` with `status=connected`.

Find a time for an interview:

```bash
curl https://calendars.example.com/v1/availability \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{
    "participants": [
      {"user_id": "42", "working_hours": {"timezone": "Europe/Berlin"}},
      {"user_id": "43", "working_hours": {"timezone": "America/New_York", "start": "08:00"}}
    ],
    "start": "2027-02-01T00:00:00Z", "end": "2027-02-06T00:00:00Z",
    "duration_minutes": 45, "buffer_before_minutes": 10
  }'
```

Book it. The `Idempotency-Key` makes it safe to retry:

```bash
curl https://calendars.example.com/v1/events \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" -H "Idempotency-Key: interview-981" \
  -d '{"calendar_id": "…", "title": "Interview", "start": "2027-02-02T15:00:00Z", "end": "2027-02-02T15:45:00Z",
       "attendees": [{"email": "candidate@example.com"}]}'
```

`GET /v1/status` checks your setup and says what is left to do. Every route is described at `/docs`, with the OpenAPI document at `/docs/json`.

### Webhooks

Add an endpoint with `POST /v1/webhooks` and keep the `secret` it returns. Requests follow [Standard Webhooks](https://www.standardwebhooks.com), so you can check signatures with their libraries.

| Type | When |
|---|---|
| `event.created`, `event.updated`, `event.deleted` | An event changed, in the calendar or through this API |
| `calendar.synced` | A calendar finished its first sync |
| `calendar.deleted` | A calendar was removed by its owner |
| `account.connected`, `account.needs_reconnect` | Access was given, or was lost |

Failed deliveries are retried for about 28 hours. A webhook can arrive twice or out of order: use the `webhook-id` header to skip repeats, and ignore an event whose `sequence` is lower than one you already handled.

## Good to know

- **Unknown is never free.** If a calendar hasn't finished syncing or was disconnected, availability returns an error that says so.
- **Recurring events** are returned as separate occurrences, and each can be changed or deleted on its own. Creating a recurring event isn't supported yet.
- **Only a window is synced:** 30 days back and a year ahead by default. An event that moves outside it is reported as deleted.
- **One deployment is one tenant.** Anyone with an API key can see every connected calendar, so keep keys on your backend.
- **Not supported yet:** iCloud, Exchange on-premises, and creating Meet or Teams links.

## More

- [How it works](docs/how-it-works.md): how changes are synced without losing or repeating any
- [Self-hosting guide](docs/self-hosting.md) and [provider setup](docs/providers.md)
- [Contributing](CONTRIBUTING.md)

MIT licensed.
