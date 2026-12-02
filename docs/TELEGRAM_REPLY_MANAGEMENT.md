# Telegram reply-based trade management

## Scope and rollout

This feature routes a Telegram **reply to its exact original signal**, scoped by workspace and monitored channel. A matching symbol, nearby post, or similar wording is never enough. No production migration, deployment, operational restart or broker action was performed while implementing this branch.

Review before deploying: when Auto-Trading and the existing execution runtime are enabled, eligible replies from enabled channels can now close positions, move stops, or cancel orders. Validate on a dedicated demo account first. Enabled channels are the trust boundary, as with entry capture: use provider-controlled channels. This change does not add individual group-member/author authorization. There is no separate management-enable switch in this change: the existing Auto-Trading, account, subscription and platform controls apply.

The schema initializer adds:

- `signals.reply_to_message_id BIGINT`, `signals.is_edited BOOLEAN NOT NULL DEFAULT FALSE`, and `telegram_version_at` for source ordering.
- `trade_management_commands`: durable parsed revisions, source timestamps, settling deadlines, submission markers, target/trade/volume audit fields, supersession links, outcomes and safe notes. RLS is enabled, as for the existing execution tables; no browser write policy is added.
- Partial indexes for due and potentially interrupted submissions.

Migration statements are idempotent. Existing message IDs and entry jobs keep their current uniqueness rules. An edited message updates the same signal row; revisions live in the audit table, not as duplicate signals. Deleting a signal's history does not erase its command audit or make the same revision executable again; deleting its workspace cascades as usual.

## Supported reply grammar

Commands are deterministic, case-insensitive and deliberately narrow. Trailing periods/exclamation marks and extra whitespace are tolerated. No LLM interprets an instruction to close somebody's trade.

| Intent | Examples | Behavior |
| --- | --- | --- |
| `CLOSE_ALL` | `Close`, `Exit`, `Close full`, `Close all` | Close the uniquely linked live broker position, not every position on the account. |
| `PARTIAL_CLOSE` | `Close 50%`, `Partial close 25%` | Percentage of the original trade's `quantity`, rounded down to a legal broker increment. Both close size and remaining size must be legal. Never promote a partial close to a full close. |
| `BREAK_EVEN` | `Move SL to BE`, `Secure`, `Set BE` | Move to the live position's open price, using existing quote-age, tick, stops/freeze and never-widen-stop rules. An already-protective stop is left alone. TP is not changed. |
| `CANCEL_PENDING` | `Cancel order`, `Cancel pending order` | Cancel only the linked still-pending broker order. An order that has already filled is not turned into a close request. |
| `SIGNAL_CORRECTION` | `SL 2000`, `TP 2020`, `Entry 2010`, `SL 2000; TP 2020` | Supply missing absolute-price parameters to an original signal that has not entered execution. |

`Partial close` without a percentage, compound/conditional instructions, repeated correction labels, invalid percentages, pips-based corrections and unsupported wording go to **Needs Review**. Forwarded/discussion replies whose local target cannot be linked, replies to replies, and new trade entries posted as replies are not guessed into trades.

The listener supports both `message.replyToMsgId` and `message.replyTo.replyToMsgId`, and captures `editDate` even on an already-edited snapshot returned by recovery. Existing 15-minute ingestion protection remains unchanged.

## Corrections and original-message edits

- Corrections re-read the original inside a workspace/channel/original-message transaction lock. They use the existing two-layer reading, `planSignalEdit`, `captureSafety`, outcome policy and entry queue, rather than a second entry-execution implementation.
- Only missing SL, TP or entry prices may be supplied. An existing parameter, entry range, or pips distance is not silently replaced by a reply. Direction and instrument must still come from the original. Original news/management blockers remain in the reading.
- Earlier reply-supplied parameters are included when subsequent replies supply another missing parameter. The source message text is retained rather than pretending the provider edited it to contain the reply.
- If the combined reading is still incomplete, the partial correction is saved and the reply is marked for review. If complete but Auto-Trading is off, the corrected signal is saved without an entry job. If complete and eligible, the normal entry job is queued and the existing engine decides whether it can actually execute.
- **Neither the original posting time nor the two-minute entry-execution age guard is reset by a correction.** An old entry cannot be resurrected by replying to it.
- Original message edits retain the existing lifecycle protection: parameters can change while `received`, `unparsed` or `unexecuted`; queued/traded entries are not repriced implicitly. Source edit metadata still updates. Management actions use the latest linked broker position/order snapshot, not an obsolete signal entry price. An original edit is not an implicit instruction to change an already-open broker trade.

## Edits, finality and idempotency

A reply waits for **five seconds of observed stability** before it is eligible. Each changed revision gets its own hash and resets that deadline; pending older revisions are superseded atomically. Duplicate delivery and older source timestamps cannot revive superseded instructions. Contradictory edits with the same second-resolution Telegram timestamp go to review because the true order cannot be established safely.

Thus `Close 50%` changed to `Close all` **before submission** sends only the close-all intent. The revision log is durable, so restarting does not forget the settling deadline or idempotency state.

**There is no way to know that a provider will never edit a message again.** The five-second window is an explicit policy, not a guarantee of the final version for all future time. The submission marker is committed before the broker call. Once an earlier revision may have been submitted, a later edited intent is recorded but **not executed automatically**. It appears as Needs Review. Completed/in-flight outcomes remain intact, with `superseded_by` recording the edit; an action already taken cannot be undone by renaming its status.

Transport timeouts and unconfirmed broker outcomes become `unknown`, with no automatic resubmission. A `submitting` record left by a crash becomes unknown after five minutes, also with no automatic retry. This deliberately favors review over closing a position twice. Broker `clientId` is stable per revision but is not claimed to provide broker-side exactly-once semantics.

This is a conservative adjustment to an unbounded “only ever execute the final edit” requirement: deployments requiring unlimited edit time need explicit provider confirmation or a human approval step, not a longer heuristic timeout.

## Routing, policy and concurrency

- All original/reply ingestion and management preparation share a PostgreSQL transaction advisory lock on workspace + channel + original message ID. Selection and updates are also row-locked. The latest stored original is read when preparing a command, not when the reply first arrived.
- One management submission lane runs separately from fresh entry jobs so a slow broker management request does not hold the entry queue. SQL claims coordinate multiple server processes; only the process that commits `submitting` may send.
- Before a broker action, recheck Auto-Trading, paid subscription, selected owned deployed account, suspension/Telegram pause, platform pause/runtime, and channel-enabled state. Authorization and snapshot reads are bounded; broker submissions time out to unknown, not retry.
- Require exactly one linked trade and an exact active position/order ID in synchronized account state. Known shared/netting mappings are refused. No active trade, ambiguous mapping, wrong symbol/account/channel/workspace, illegal lot size or unsafe BE quote results in `MANAGEMENT_FAILED` logging and Needs Review.
- State can still change at the broker after a snapshot (manual trades, fills, other protection actions). Broker refusals/partial fills are not retried as if nothing happened. Confirmed close amounts update remaining volume when known; unreported partial fills are not invented. Before a manual retry, reconcile the live account.
- Statuses on reply rows are `management_pending`, `management_executed` (UI: Management applied), and `management_failed` with `needsReview=true`. “Applied” on a correction means it was applied to the original; the original signal carries the entry execution outcome. Aggregate audit logs do not print tokens or message bodies.
- Socket updates occur after transaction commit, remain workspace-scoped and keep the existing bounded preview allowlist. Public metadata includes `replyToMessageId` and `isEdited`.

## Verification

The new tests use PGlite (test-only dependency) to execute the **production PostgreSQL schema and actual service SQL**, including constraints, UPSERTs, and revision transactions. The actual `saveSignal` function body is exercised in a dependency-injected harness without starting HTTP listeners or real accounts. MetaAPI is mocked. PGlite's single connection does **not** prove multi-process advisory-lock scheduling or real broker idempotency; review the SQL and verify the rollout on a demo workspace.

Coverage includes all four broker intents; actual Telegram reply ingestion; exactly 50% of original volume; missing-SL correction through actual entry execution; sequential corrections; reply edits before and during submission; edited original state; old revision/replay/restart; same-second ambiguity; min lots; account/plan/pause/channel guards; wrong workspace/channel; shared mapping; stale BE quotes; crash-to-unknown; old entry age preservation; and nonblocking management/entry lanes.

Validation on this branch:

- Server: **1,093 tests passed**, including both TypeScript checks.
- Client: **326 tests passed**.
- Client production build passed (existing large-chunk/build-environment warnings remain).
- New feature suite: **48 tests**; additional full-close adapter and UI outcome regressions.
- `git diff --check`: clean.

To reproduce before merging/deploying:

```sh
npm ci --prefix server
npm test --prefix server
npm ci --prefix client
npm test --prefix client
npm run build --prefix client
git diff --check
```

After review/deployment, use a dedicated demo workspace/account. Verify ordinary original capture, all command types, and a reply edit within the settling window. Verify Auto-Trading OFF produces no broker actions, and missing/wrong targets show Needs Review. Reconcile live position sizes and SL/order state against the command log. Do not deliberately repeat an uncertain broker request. No production trade or connector mutation is part of this PR.
