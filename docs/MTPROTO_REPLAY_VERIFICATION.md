> Follow-up: [bounded channel freshness recovery](TELEGRAM_CHANNEL_RECOVERY.md) supersedes this original design's no-history-on-sweep behavior. Durable differences remain primary; a small independent audit now detects silent capture gaps.

# MTProto replay storm: fix and verification

## Root cause found in the code

At the PR #89 merge commit, the global update checkpoint existed **only on the client object in RAM**. GramJS `StringSession.save()` saves authorization/DC data, not update state. A fresh process therefore lost the checkpoint. The normalization also omitted `seq`, and the slice reader looked for `state` rather than Telegram's actual `intermediateState` field.

Separately, `runCatchUpPass()` explicitly called `getMessages(entity, { limit: ... })` on **every sweep**. There was no `GetChannelDifference` call or saved per-channel `pts` in that path. On a quiet channel its last 15 messages can be weeks old. Thus repeated “Historical message ignored” lines did not establish that Telegram itself was replaying unacknowledged updates: the application was repeatedly requesting old channel history. The Bot API `getUpdates` retention/`update_id + 1` model does not describe this MTProto client.

## Changes

- New `telegram_update_states` table, created through the existing idempotent schema initializer. The key is `(user_id, session_key, channel_id)`; `channel_id = ''` denotes global state, otherwise it stores that monitored channel's `pts`. `state` is JSONB. RLS is enabled without public policies, and deleting the workspace cascades to its checkpoints.
- `session_key` is a SHA-256 digest of the exported authorization session, never the session itself. Checkpoints survive rebuilding a client/process with the same login; another workspace/login cannot inherit them. A different authorization/DC session intentionally establishes a new baseline.
- Production listener explicitly receives the durable state store. It restores **global `pts`, `qts`, `seq`, `date` before reconciliation**. A corrupt/unreadable checkpoint fails reconciliation without silently resetting to zero.
- Global `DifferenceSlice.intermediateState`, final `Difference.state`, and `DifferenceEmpty.seq/date` are handled. Each page's relevant messages/edits are ingested with `replayed: true` **before** its checkpoint is saved, and each slice is durable before requesting the next slice. Merely seeing some pushes no longer advances a durable checkpoint past an unconsumed gap. Concurrent reconciliations for a client share one operation.
- Production channel sweeps now use `updates.GetChannelDifference` with **that channel's saved `pts`**, not the global `pts`, a message ID, or zero. New channels seed from `channels.GetFullChannel.fullChat.pts`. `ChannelDifferenceEmpty` advances no unnecessary history; `ChannelDifferenceTooLong` takes its authoritative cursor from `dialog.pts`. Edits in `otherUpdates` go through the edit path.
- Bounded channel pages, RPC deadlines, pause/replacement/budget checks, flood-wait persistence and Telegram's suggested timeout remain in force. Budgeted sweeps rotate to avoid starving channels at the end of the list. Basic legacy groups use the account difference; they do not support the channel difference API. The old history reader remains only for explicitly injected non-durable/legacy callers, not the server's production configuration.
- Conditional upserts prevent late results from a retired client overwriting newer durable `pts/qts/date`. A suppressed stale write returns the existing checkpoint.
- Signal write failures or checkpoint failures retain the prior cursor. A crash after saving a signal but before checkpointing can replay the page once: existing `(workspace, channel, Telegram message)` deduplication makes this **at-least-once** behavior safe, not a claim of cross-system exactly-once transactions. Intentionally ignored/unmonitored/old messages may be acknowledged; the existing 15-minute historical/execution safety policy is unchanged.
- MTProto transport acknowledgements (`msgs_ack`) remain the library's responsibility. Our durable checkpoint is the application's processed position used in subsequent difference requests. There is no Bot API `offset` or Redis consumer group/`XACK` in this system.
- The app logger previously emitted every level and ignored `LOG_LEVEL`. It now filters at **info by default**, supports explicit `debug/info/warn/error`, and fails to info for invalid settings. `render.yaml` and `.env.example` set `LOG_LEVEL=info`. “Historical message ignored” remains debug-only. Existing warning/error visibility and secret redaction are preserved.

### Critical defense-in-depth: 15-minute cutoff is retained

`MAX_HISTORY_SYNC_MS` remains **`15 * 60 * 1000`**. The guard in `ingestMessage` is unchanged and runs before channel lookups or `saveSignal`, the path that can queue execution and emit sockets. Cursor persistence does not bypass it: both global and per-channel difference results go through the same guard. The existing policy checks `editDate` when present, otherwise the post's `date`; this behavior was not changed.

Regression coverage includes the existing real GramJS push-dispatch test and new durable global/channel replay tests containing messages aged **15m01s, 1 hour, 10 days and 26 days**, plus a fresh control. Only the fresh control reaches `saveSignal`. Intentionally rejected historical posts still allow the processed page's cursor to be committed, so a subsequent restart does not re-fetch that backlog. Another test pins the unchanged inclusive boundary: exactly **15m** passes the capture age guard; **15m01s** fails, for pushed and replayed posts. Passing capture age checks does not bypass the separate execution safety checks.

### First deployment / recovery policy

There are **no old durable checkpoints to migrate**. The first successful sight of a login/channel establishes its **current** Telegram state and does not walk historical messages to invent a baseline. Consequently, pre-baseline downtime messages are not backfilled on that first adoption. Subsequent restarts/sweeps resume from the saved state. Expired `TooLong` gaps cannot promise arbitrary historical recovery; current bounded difference contents still pass the existing age policy. This deliberately avoids replaying/trading weeks-old posts.

## PR #89 verification: live evidence versus local proof

| Check | Evidence / status |
| --- | --- |
| Live release SHA | **Verified** via `https://telegram-copier-api-l1mj.onrender.com/health`: `gitCommit` was `f1d6b03ce115617f3af6c10b5b6881c914ba1c33`, exactly the merge commit returned by `gh pr view 89`. The response also reported `database: ok` and `startup.ready: true`. |
| Live authenticated `/api/signals` encoding/body | **Not independently verified on the live wire.** The page-fetch tool could retrieve health but failed to retrieve `/api/signals`; it supplies no authenticated app session or raw response headers. No authentication bypass or production credential retrieval was attempted. |
| Compression and SQL preview behavior | **Verified locally** against the actual production middleware registration and route handler. HTTP tests negotiate gzip (`Content-Encoding: gzip`, `Vary: Accept-Encoding`), gunzip/decode the body, assert 200-character previews and the exact SQL truncation expression, and check identity fallback and `no-store`. The database-free route harness models the SQL projection; it is not a live PostgreSQL query. |
| Socket allowlist / preview bound | **Verified in matching source and tests**, not an authenticated live WebSocket capture. Both `signal:received` call sites still use `toSignalPreview`. Tests verify explicit UI field names, omission of arbitrary/private/raw/transport fields, Unicode bounds and no mutation of execution rows. No PR #89 socket/API implementation changes are needed in this PR. |
| Full-message lazy loading | **Verified locally**, including the actual route, authentication requirement, workspace isolation, UUID/404 behavior, untruncated original text and one explicit detail read after the list. Client interaction tests cover click-only requests, retry, reuse on polls and invalidation on message edits. An authenticated production click remains to be checked. |

Re-running `node server/scripts/measure-bandwidth.mjs` yields PR #89's same synthetic results: for 1,000–5,000-character messages, roughly 47–85% smaller list JSON; the 50-row list shrinks 69.5–92.7% **relative to its already-gzipped previous body**. Short messages incur small list metadata overhead. These are not measured monthly Render savings, and the reduction from avoiding repeated Telegram history downloads has not been quantified against production traffic.

## Validation

- `npm test --prefix server`: both TypeScript checks and **1,033 passing tests**.
- `npm test --prefix client`: **325 passing tests**.
- `npm run build --prefix client`: passes; existing large-chunk and absent local Supabase build-variable warnings remain.
- `git diff --check`: clean.
- New regression coverage uses real MTProto request constructors with controlled RPC/SQL doubles: global slice checkpoints and restart; channel sweep/restart without any history call; first-sight seeding; processing/checkpoint failure; `DifferenceEmpty`; `ChannelDifferenceTooLong`; independent users/logins/channels; stale-writer protection; flood waits; invalid state; concurrent sync; channel fairness; and log filtering. These are deterministic tests, not a claim of a real Telegram/PostgreSQL restart experiment.
- Sandbox Node 22.22.3 is below the repository's existing >=22.23.4 pin (npm warning); tests passed. No dependency/runtime pin changes.

## Deployment / live follow-up (not performed by this branch-only PR)

1. Deploy the API after review; the existing schema initializer creates the checkpoint table before runtime workers start. Keep existing execution/age safety settings. If Render has an explicit `LOG_LEVEL=debug`, change it to `info` too—the default cannot override an intentional environment setting.
2. Check `/health.gitCommit` against this PR's eventual deployment commit, not just PR #89. Do not delete checkpoint rows to test a normal restart: that tests first-sight seeding instead of restoration.
3. On a controlled workspace, inspect checkpoints using authorized database access before and after a restart and another sweep. Expect global `pts/qts/seq/date` and per-channel `pts` to persist/advance, not reset. Do not print authorization sessions or signal bodies in logs. Read-only query example:

   ```sql
   SELECT user_id, channel_id, state->>'pts' AS pts, state->>'qts' AS qts,
          state->>'seq' AS seq, state->>'date' AS date, updated_at
   FROM telegram_update_states
   ORDER BY updated_at DESC;
   ```

4. Confirm the production bandwidth behavior using an authorized app session. On a machine where you control credentials, the following reads only; never paste the token into chat or commit it. Node fetch automatically decompresses gzip while preserving the response header:

   ```sh
   read -rsp 'Application bearer token (local only): ' API_TOKEN; echo
   export API_TOKEN
   node --input-type=module <<'JS'
   import assert from 'node:assert/strict';
   const base = 'https://telegram-copier-api-l1mj.onrender.com';
   const headers = { Authorization: `Bearer ${process.env.API_TOKEN}`, 'Accept-Encoding': 'gzip' };
   const response = await fetch(`${base}/api/signals?limit=100`, { headers });
   assert.equal(response.status, 200);
   const { signals } = await response.json();
   console.log('encoding:', response.headers.get('content-encoding'), 'rows:', signals.length);
   // Compression has the existing ~1 KB threshold; an empty/tiny response need not be gzipped.
   for (const row of signals) assert.ok(Array.from(row.message || '').length <= 200);
   const long = signals.find((row) => row.messageTruncated);
   if (long) {
     const detail = await fetch(`${base}/api/signals/${encodeURIComponent(long.id)}/message`, { headers });
     assert.equal(detail.status, 200);
     const { signal } = await detail.json();
     assert.ok(Array.from(signal.message).length > 200);
     console.log('lazy-load original verified; text not printed');
   } else console.log('No long-message fixture: lazy-load length check not exercised');
   JS
   unset API_TOKEN
   ```

5. In the signed-in browser, inspect Network → WebSocket messages for an ordinary capture and a text edit. Check `signal:received` keys against `SIGNAL_PUBLIC_FIELDS` plus `message/messageTruncated`, preview length ≤200 Unicode code points, and absence of raw payload/transport IDs. Click “Show full message” and verify the detail request occurs only on demand and is not repeated by each poll. Use a test workspace with automatic trading disabled for any deliberately generated fixture.
6. Compare Render transfer per active workspace and confirm historical-message debug lines disappear at info. Log suppression alone is not the cursor fix; both the persisted checkpoints and the absence of repeated history requests matter.

No production database changes, deployment, merge, or live trading actions were performed during this task.
