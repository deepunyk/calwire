# How it works

Calwire keeps a copy of each calendar in Postgres. Reads and availability are answered from that copy. Writes go to the provider first, and the result is saved straight away.

## Syncing

Google and Microsoft both hand out a cursor and later return what changed since. Everything here is about using it without losing or repeating a change.

**Notifications only mark a calendar as due.** Neither provider guarantees delivery, so a notification sets `next_sync_at` to now, and polling sets it to a later time. Several notifications at once become one sync. One that arrives during a sync causes another.

**One worker per account.** A worker claims an account with a lease in the `accounts` table. Providers limit requests per person, so the claim covers all of that person's calendars. If a worker dies, its lease runs out and another one continues. If a slow worker loses its lease, its result is thrown away.

**Changes commit together.** The events, the webhooks they cause and the new cursor are saved in one transaction. If it fails, the next sync fetches the same changes again.

**Replays are harmless.** Each event has a hash of what the API shows. A change that matches the stored hash does nothing, so an expired cursor can be handled by reading the whole calendar again: only real differences are announced.

**The window moves.** Cursors are tied to the date range they were created for. Calwire syncs a week more than it promises on each side and does a full sync to move the range when that runs out.

## Provider differences

| | Google | Microsoft |
|---|---|---|
| Occurrences of a series | Complete events | An ID and times. Details come from the stored series |
| Changed events | Complete | May only contain what changed |
| Refresh tokens | Stay the same | Replaced on every use, so a refresh holds a row lock |
| Retried creates | We choose the event ID | `transactionId` |
| Time zones | IANA | Windows names |

The adapters in `src/providers` turn both into one format. A field the provider left out stays absent, which is different from `null`. `applyChanges` in `src/events.ts` does the merging.

## Writes and syncs at the same time

A sync may have read a calendar just before the API changed it. Two rules keep the newer version: an event is never replaced by one with an older modification time, and a full sync only removes events that were stored before it started.

## Webhooks

Deliveries are rows in Postgres, claimed with `FOR UPDATE SKIP LOCKED`. Claiming one moves its next attempt forward, so a crash leads to a retry.

## Security

- Tokens and webhook secrets are encrypted with AES-256-GCM. Each account token is tied to its account.
- Connect links expire after 30 minutes and work once. The flow uses PKCE and must finish in the browser that started it.
- Notifications are checked against a secret stored per subscription.
- Request logs contain routes, not URLs, because URLs carry tokens.

Treat a connect link like a password reset link: whoever completes it connects their calendar to the `user_id` it was made for.

## Scaling

Run as many copies as you like against one database. `WORKER=off` makes a copy serve only the API.
