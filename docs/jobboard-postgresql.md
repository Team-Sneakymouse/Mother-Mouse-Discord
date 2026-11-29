# Job Board: PostgreSQL hooks consumer

Replaces only `lom2_listed_jobs` PocketBase realtime subscription/writeback. All unrelated PocketBase integrations and credentials remain unchanged. Counterpart: Team-Sneakymouse/psql-hooks PR #1 (merged); plugin must use PostgreSQL with trigger capture enabled.

## Required production configuration

- `JOBBOARD_HOOKS_URL=https://hooks.danidipp.com` — credential-free HTTPS origin, never a PostgreSQL URL.
- `JOBBOARD_INTERNAL_SECRET` — same server-side secret as hooks `INTERNAL_WEBHOOK_SECRET`. Never expose it in Discord or commit it.
- Discord bot needs View Channel, Read Message History, Send Messages, Embed Links and Attach Files in channel `1233508899630481408`.

Missing/unsafe configuration throws explicitly at feature initialization. Bot still needs its existing PocketBase settings for other features. The bot keeps no local state.

## HTTP contract

All calls use HTTPS, `X-Internal-Secret`, JSON, redirects disabled and a 10s deadline including response body reads. Requests are aborted at shutdown.

1. `POST /internal/lom/jobs/discord/claim` with `{"limit":1}`.
2. Validate `{items:[{eventId:string,leaseToken:string,kind:"create"|"end",job:JobData}],hasMore:boolean}`. Only exact port 50001 is accepted; missing/zero/foreign ports fail closed. Snapshot timestamps are numeric epoch milliseconds. No DB credentials.
3. Process at most one event per poll; then `POST /internal/lom/jobs/discord/ack` with `{eventId,leaseToken,discordMessageId?}`. Validate `{ok:true}`. Hooks stores `discordMessageId` on the job row. Any HTTP failure (including stale lease 409) leaves work for hooks expiry/retry.

Polling waits 5s after completion, never overlaps. Hooks lease is 120s; Discord operation waits are bounded to 15s and further actions stop after 90s of event processing. Feature shutdown removes its readiness handler, aborts HTTP and awaits in-flight polling. `Lom2JobBoard` returns an async stop function; `bot.ts` owns SIGINT/SIGTERM, awaits this stop, closes HTTP/Discord/PocketBase connections, and exits. A 30s process deadline forces exit if cleanup hangs.

## Delivery

Create events post the embed (map link, poster PNG attachment) and ack with the new message ID. If the snapshot already carries a `discordMessageId`, the event is acked without posting. If a send succeeds but the ack fails (crash, timeout, stale lease), the retried event posts the job again. That rare duplicate is accepted; delete it by hand if it matters.

End events use the job row's `discordMessageId`. They update the message to gray/Expired, keeping its thumbnail attachment and removing the map URL; deleted jobs delete the message. Missing Discord messages (Unknown Message 10008) and end events with no message ID are acknowledged, not recreated. Other Discord errors retry. Hooks FIFO makes ended-before-claim jobs process create before end.
