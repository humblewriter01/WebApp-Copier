# Recovery when a monitored Telegram channel silently misses posts

## Evidence and scope

Read-only investigation found enabled channels with durable checkpoints but missing public posts. That establishes a capture gap, not its exact Telegram/transport cause. A checkpoint's `updated_at`, an empty difference, and a healthy account heartbeat are not proof that every monitored channel delivered its posts.

The previous durable implementation had three recovery blind spots:

- It relied exclusively on channel differences after adopting the current channel pts on first sight. If differences did not return a missing post, there was no independent recent-message check.
- The server's normal difference timeout and flood wait shared one deadline. The early return prevented any independent channel check during a normal timeout (observed deadlines were about 300 seconds).
- The durable sweep did not increment the existing missed-while-attached counter, so that path could recover posts without activating the existing stream-rebuild detector.

This change closes those recovery gaps. It does **not** claim a proven root cause for the production transport failure or a successful live deployment/restart test.

## Behavior

- Keep durable global and channel MTProto differences as the primary recovery mechanism. Existing request constructors and saved-pts polling remain unchanged.
- Independently audit recent channel messages when a scheduled catch-up reaches that channel. Complete audits run at most once per 60 seconds per workspace/login/channel, **not** on a dedicated one-minute timer. Existing catch-up cooldown, channel rotation, spacing, and work budget still apply; the normal periodic gap sweep is roughly 3 minutes plus spread.
- Fetch at most **two pages of 15 messages** per channel audit invocation. Use message-ID watermarks and an offset continuation to avoid re-downloading the newest page on every sweep. Continuations resume on the next scheduled pass, including after restart. This intentionally reintroduces a small bounded history read as a reliability/bandwidth tradeoff, rather than the previous unrestricted repeated latest-history behavior. A busy channel may need multiple passes; recovery within 15 minutes is not an unconditional guarantee.
- Complete when a page is short or crosses the age cutoff. Do not walk weeks of history. Historical bodies fetched in the bounded page are discarded before ingest, counters, per-post logs, `saveSignal`, or execution queueing. Normal edits continue to rely on MTProto updates/differences; the ID audit is not an exhaustive edit-history scanner.
- Pass fresh bodies through the existing replay ingestion and text deduplication path, including channel-enabled/workspace matching. Resolve the stored channel identity, falling back from a reassigned username to its numeric ID; reject a wrong-peer history response rather than advancing its watermark.
- Keep the **15-minute `MAX_HISTORY_SYNC_MS` guard unchanged** in the listener. The audit has an additional age guard using `editDate ?? date`, with exactly 15 minutes still accepted. There is no backfill exception for older missed posts.
- First sight adopts valid current pts and audits fresh posts instead of silently skipping all pre-seed posts. It never calls a channel difference with pts zero.
- Persist `recentAudit` metadata alongside (never in place of) pts only after processing succeeds. A budget interruption saves a continuation for the successfully processed prefix; failures leave the previous audit watermark available for retry. The existing text dedup handles a post saved before an audit checkpoint fails. This is not a new database-level exactly-once guarantee.
- Store actual flood deadlines in `floodUntil`, separately from normal `nextDifferenceAt`. Floods from resolution, difference, or history suppress all three RPC paths until the deadline, including after restart. A first-sight flood can leave `{pts: 0, seedPending: true, floodUntil}` solely as a backoff placeholder: it must fetch a valid current pts before any difference. Existing pre-change `nextDifferenceAt` values cannot be retrospectively classified as normal versus flood; those short-lived values remain difference deadlines.
- Count fresh replay saves in the durable path for the existing rate-limited stream-rebuild detector. Recovery emits a warning with channel ID and aggregate counts, **not** message bodies or authorization material; ordinary audit status is debug-level.

No migration, checkpoint deletion, production data mutation, operational restart, or test trade is required/performed by this PR. It does not enable Auto-Trading.

## Verification

`npm test --prefix server`: both TypeScript checks and **1,044 passing tests**.

Regression coverage includes empty differences with a 300-second normal timeout; persisted audit throttle/watermark; first-sight recovery; inclusive 15-minute boundary and rejection of hour/day-old posts; actual listener dedup; failed capture/checkpoint; two-page bound; restart continuation; budget interruption and pause; flood backoff on existing and first-sight channels; reassigned username/wrong-peer rejection; and missed-while-attached detection. Tests use controlled RPC/SQL doubles, not production Telegram traffic.

After review/deployment, verify the deployed commit and use a fresh post in each affected channel with Auto-Trading OFF. Check Signal History / actual saved rows (not just the compact three-row dashboard). Normal push should capture it promptly; if push misses, the next eligible audit should log `Telegram channel audit recovered missed messages`. Record posting time, capture time, channel and message ID. A repeated recovery warning indicates a continuing live-stream problem even when audit recovery succeeds. Do not delete checkpoints or relax the age filter to recover already-expired posts.

For the original durable-cursor design and remaining authenticated bandwidth/live-restart checks, see [MTPROTO_REPLAY_VERIFICATION.md](MTPROTO_REPLAY_VERIFICATION.md). Its original no-history-on-sweep statements describe the pre-audit implementation and are superseded here.
