import { createHash } from 'node:crypto';
import { withDeadline } from './schema-sql.js';
import { parseTradeManagement, correctionReading } from './trade-management-parser.js';
import { prepareManagementAction, managementResult } from './trade-management-broker.js';

export const MANAGEMENT_SETTLE_MS = 5_000;
const MAX_COMMAND_AGE_MS = 15 * 60_000;
const FAILURE_NOTE = 'Trade management could not be completed safely. Review this reply before taking further action.';
const id = (value) => /^\d+$/.test(String(value)) && BigInt(value) > 0n ? String(value) : null;
const versionTime = (channel) => channel.editedAt != null ? Number(channel.editedAt) * 1000 : Date.parse(channel.sentAt);

/** A durable revision log, not an in-memory debounce. All writers lock the same original-message key.
 * Submission is committed BEFORE touching the broker; a crash can lose liveness, never cause an automatic retry.
 */
export function createTradeManagementService({ pool, trading, resolveToken, saveCorrection,
  runtimeEnabled = false, isTradingPaused = async () => true, onChange = (_user, _row) => {},
  notify = () => {}, logger = /** @type {LoggerMethods} */ (console), now = () => Date.now(), settleMs = MANAGEMENT_SETTLE_MS,
  selectColumns = '*' }) {
  async function transaction(userId, channelId, rootId, work) {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify([userId, channelId, String(rootId)])]);
      const result = await work(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { db.release(); }
  }
  async function publicRow(db, userId, signalId) {
    const { rows } = await db.query(`SELECT ${selectColumns} FROM signals WHERE user_id=$1 AND id=$2`, [userId, signalId]);
    return rows[0];
  }
  async function review(db, command, note = FAILURE_NOTE, status = 'failed') {
    await db.query('UPDATE trade_management_commands SET status=$2,note=$3,finished_at=NOW() WHERE id=$1', [command.id, status, note]);
    await db.query("UPDATE signals SET status='management_failed',needs_review=TRUE,execution_ready=FALSE,execution_note=$3 WHERE user_id=$1 AND id=$2", [command.user_id, command.signal_id, note]);
    logger.warn?.(JSON.stringify({ message: 'MANAGEMENT_FAILED', commandId: command.id, userId: command.user_id, reason: status }));
    return { row: await publicRow(db, command.user_id, command.signal_id), userId: command.user_id };
  }

  async function capture(userId, message, channel, saveOriginal) {
    const messageId = id(channel.telegramMessageId);
    const replyId = channel.replyToMessageId == null ? null : id(channel.replyToMessageId);
    if (!messageId || (channel.replyToMessageId != null && !replyId)) throw new Error('Invalid Telegram reply/message identity.');
    const versionMs = versionTime(channel);
    if (!Number.isFinite(versionMs)) throw new Error('Telegram message version is missing.');
    const row = await transaction(userId, channel.channelId, replyId || messageId, async (db) => {
      const { rows } = await db.query("SELECT * FROM signals WHERE user_id=$1 AND channel_id=$2 AND telegram_message_id=$3 AND source='telegram' FOR UPDATE", [userId, channel.channelId, messageId]);
      const existing = rows[0];
      const previousMs = Date.parse(existing?.telegram_version_at || existing?.edited_at || existing?.sent_at);
      if (existing && (versionMs < previousMs || (existing.is_edited && !channel.editedAt))) return publicRow(db, userId, existing.id);
      if (!replyId) {
        if (existing?.reply_to_message_id != null) throw new Error('A reply cannot be changed into a new entry.');
        const saved = await saveOriginal(db);
        if (!saved?.id) throw new Error('Original signal was not saved.');
        await db.query('UPDATE signals SET is_edited=is_edited OR $3,telegram_version_at=$4 WHERE user_id=$1 AND id=$2', [userId, saved.id, Boolean(channel.edited || channel.isEdited), new Date(versionMs)]);
        return publicRow(db, userId, saved.id);
      }
      if (existing?.reply_to_message_id != null && String(existing.reply_to_message_id) !== replyId) throw new Error('The reply target changed; automatic routing was refused.');
      const text = String(message || '').slice(0, 5000);
      const parsed = parseTradeManagement(text, replyId);
      const revisionKey = createHash('sha256').update(JSON.stringify([versionMs, replyId, text])).digest('hex');
      const { rows: revisions } = await db.query('SELECT * FROM trade_management_commands WHERE user_id=$1 AND channel_id=$2 AND reply_message_id=$3 ORDER BY version_at DESC,created_at DESC', [userId, channel.channelId, messageId]);
      if (revisions.some((revision) => revision.revision_key === revisionKey)) return existing ? publicRow(db, userId, existing.id) : null;
      const latest = revisions[0];
      if (latest && versionMs < Date.parse(latest.version_at)) return existing ? publicRow(db, userId, existing.id) : null;
      const sameSecondConflict = latest && versionMs === Date.parse(latest.version_at);
      const alreadySubmitted = revisions.some((revision) => revision.submitted_at != null);
      const reason = alreadySubmitted ? 'An earlier version of this reply may already have reached the broker. Review the account; the edit was not executed again.'
        : sameSecondConflict ? 'Conflicting reply edits have the same Telegram timestamp. Review the final instruction manually.'
          : Math.abs(now() - versionMs) > MAX_COMMAND_AGE_MS ? 'This management reply is too old to execute safely.'
            : parsed.reason;
      const needsReview = parsed.needsReview || Boolean(reason);
      const { rows: saved } = await db.query(
        `INSERT INTO signals(user_id,channel_id,channel_title,telegram_message_id,source,message,status,execution_ready,needs_review,execution_note,reply_to_message_id,is_edited,sent_at,edited_at,telegram_version_at)
         VALUES($1,$2,$3,$4,'telegram',$5,$6,FALSE,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (user_id,channel_id,telegram_message_id) WHERE source='telegram' AND channel_id IS NOT NULL AND telegram_message_id IS NOT NULL
         DO UPDATE SET message=EXCLUDED.message,status=EXCLUDED.status,execution_ready=FALSE,needs_review=EXCLUDED.needs_review,execution_note=EXCLUDED.execution_note,
           reply_to_message_id=EXCLUDED.reply_to_message_id,is_edited=signals.is_edited OR EXCLUDED.is_edited,edited_at=EXCLUDED.edited_at,telegram_version_at=EXCLUDED.telegram_version_at
         RETURNING id`,
        [userId, channel.channelId, channel.title || null, messageId, text, needsReview ? 'management_failed' : 'management_pending', needsReview,
          reason || 'Waiting briefly for reply edits before applying this instruction.', replyId, Boolean(channel.edited || channel.isEdited),
          channel.sentAt, channel.editedAt != null ? new Date(Number(channel.editedAt) * 1000) : null, new Date(versionMs)],
      );
      const signalId = saved[0].id;
      const { rows: added } = await db.query(
        `INSERT INTO trade_management_commands(user_id,signal_id,channel_id,reply_message_id,root_message_id,revision_key,version_at,intent,percent,correction,status,ready_at,note)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13) RETURNING *`,
        [userId, signalId, channel.channelId, messageId, replyId, revisionKey, new Date(versionMs), parsed.intent, parsed.percent,
          JSON.stringify(parsed.correction), needsReview ? 'failed' : 'settling', new Date(now() + Math.max(1000, settleMs)), reason || null],
      );
      await db.query("UPDATE trade_management_commands SET status='superseded',superseded_by=$4,finished_at=NOW() WHERE user_id=$1 AND channel_id=$2 AND reply_message_id=$3 AND id<>$4 AND submitted_at IS NULL AND status IN ('settling','failed')", [userId, channel.channelId, messageId, added[0].id]);
      await db.query('UPDATE trade_management_commands SET superseded_by=$4 WHERE user_id=$1 AND channel_id=$2 AND reply_message_id=$3 AND id<>$4 AND superseded_by IS NULL', [userId, channel.channelId, messageId, added[0].id]);
      if (needsReview) logger.warn?.(JSON.stringify({ message: 'MANAGEMENT_FAILED', commandId: added[0].id, reason: 'review-required' }));
      return publicRow(db, userId, signalId);
    });
    if (row) onChange(userId, row);
    notify();
    return row;
  }

  async function gate(db, command, trade = null) {
    if (!runtimeEnabled || await isTradingPaused()) throw new Error('Automatic execution is unavailable or paused.');
    const { rows } = await db.query(`SELECT s.auto_trading_enabled,s.execution_account_id,u.subscription_status,u.is_suspended,u.telegram_paused,
      a.state,a.managed_by_app FROM settings s JOIN users u ON u.id=s.user_id
      LEFT JOIN metaapi_accounts a ON a.user_id=s.user_id AND a.metaapi_account_id=s.execution_account_id WHERE s.user_id=$1`, [command.user_id]);
    const settings = rows[0];
    if (!settings?.auto_trading_enabled || settings.is_suspended || settings.telegram_paused
      || !['active', 'non_renewing'].includes(settings.subscription_status) || settings.state !== 'DEPLOYED'
      || !settings.execution_account_id || (trade && settings.execution_account_id !== trade.metaapi_account_id)) {
      throw new Error('The workspace, plan or selected trading account does not allow this command.');
    }
    const { rows: enabled } = await db.query('SELECT channel_id FROM channels WHERE user_id=$1 AND channel_id=$2 AND enabled=TRUE', [command.user_id, command.channel_id]);
    if (!enabled[0]) throw new Error('This channel is no longer monitored.');
    return settings;
  }

  async function processOne() {
    // A stopped process might have sent the request. Never put it back on the queue.
    const { rows: stalled } = await pool.query("UPDATE trade_management_commands SET status='unknown',note=$1,finished_at=NOW() WHERE status='submitting' AND submitted_at < NOW()-INTERVAL '5 minutes' RETURNING *", [FAILURE_NOTE]);
    for (const command of stalled) {
      await pool.query("UPDATE signals SET status='management_failed',needs_review=TRUE,execution_note=$3 WHERE user_id=$1 AND id=$2", [command.user_id, command.signal_id, FAILURE_NOTE]);
      logger.warn?.(JSON.stringify({ message: 'MANAGEMENT_FAILED', commandId: command.id, reason: 'stale-submission-unknown' }));
      const row = await publicRow(pool, command.user_id, command.signal_id);
      if (row) onChange(command.user_id, row);
    }
    const { rows: due } = await pool.query("SELECT * FROM trade_management_commands WHERE status='settling' AND ready_at <= NOW() ORDER BY ready_at,id LIMIT 1");
    const candidate = due[0];
    if (!candidate) return { claimed: false };
    const prepared = await transaction(candidate.user_id, candidate.channel_id, candidate.root_message_id, async (db) => {
      const { rows } = await db.query("SELECT * FROM trade_management_commands WHERE id=$1 AND status='settling' AND ready_at<=NOW() FOR UPDATE SKIP LOCKED", [candidate.id]);
      const command = rows[0];
      if (!command) return null;
      try {
        if (Math.abs(now() - Date.parse(command.version_at)) > MAX_COMMAND_AGE_MS) throw new Error('The reply expired before it could be applied.');
        const { rows: originals } = await db.query("SELECT * FROM signals WHERE user_id=$1 AND channel_id=$2 AND telegram_message_id=$3 AND source='telegram' FOR UPDATE", [command.user_id, command.channel_id, String(command.root_message_id)]);
        const original = originals[0];
        if (!original || original.reply_to_message_id != null) throw new Error('The original signal was not found in this workspace and channel.');
        if (command.intent === 'SIGNAL_CORRECTION') {
          const reading = correctionReading(original, command.correction);
          const updated = await saveCorrection(db, original, reading);
          if (!updated?.executionReady) return { command, updated, ...await review(db, command, 'The correction was saved, but the original signal still needs review before execution.') };
          await db.query("UPDATE trade_management_commands SET status='executed',finished_at=NOW(),note='Missing parameters merged and safety checks reapplied.' WHERE id=$1", [command.id]);
          await db.query("UPDATE signals SET status='management_executed',needs_review=FALSE,execution_note='Correction applied to the original signal.' WHERE user_id=$1 AND id=$2", [command.user_id, command.signal_id]);
          return { command, updated, row: await publicRow(db, command.user_id, command.signal_id) };
        }
        await gate(db, command);
        const { rows: trades } = await db.query("SELECT * FROM trades WHERE user_id=$1 AND signal_id=$2 AND status IN ('executed','pending','filled') FOR UPDATE", [command.user_id, original.id]);
        if (trades.length !== 1) throw new Error('No unique active trade is linked to the original signal.');
        const trade = trades[0];
        // Shared netting positions cannot safely be closed on behalf of just one entry signal.
        const brokerId = command.intent === 'CANCEL_PENDING' ? trade.broker_order_id : trade.broker_position_id;
        const { rows: links } = await db.query(`SELECT id FROM trades WHERE user_id=$1 AND metaapi_account_id=$2
          AND (broker_position_id=$3 OR broker_order_id=$3) AND status IN ('executed','pending','filled')`, [command.user_id, trade.metaapi_account_id, brokerId]);
        if (!brokerId || links.length !== 1) throw new Error('The broker trade mapping is missing or shared by multiple entries.');
        const settings = await gate(db, command, trade);
        const token = await withDeadline(resolveToken(command.user_id, trade.metaapi_account_id, settings.managed_by_app), 8000, 'management authorization');
        if (!token) throw new Error('Trading account authorization is unavailable.');
        const state = await withDeadline(trading.getAccountState({ token, accountId: trade.metaapi_account_id, symbol: trade.symbol }), 8000, 'management broker snapshot');
        const action = await prepareManagementAction({ command, trade, trading, token, state, now: now() });
        await gate(db, command, trade);
        await db.query("UPDATE trade_management_commands SET status='submitting',submitted_at=NOW(),trade_id=$2,requested_volume=$3,target_broker_id=$4 WHERE id=$1 AND status='settling'", [command.id, trade.id, action.volume ?? null, brokerId]);
        return { command, action, trade };
      } catch (_error) {
        // Never expose tokens/provider exceptions. The audit marker and stable command ID identify the failure.
        return { command, ...await review(db, command) };
      }
    });
    if (!prepared) return { claimed: false };
    const { command } = prepared;
    if (prepared.action) {
      let outcome = /** @type {Record<string, any>} */ ({ ok: false, unknown: true });
      try { outcome = managementResult(await withDeadline(prepared.action.send(), 15000, 'management broker submission')); } catch { /* unknown: never retry */ }
      await transaction(command.user_id, command.channel_id, command.root_message_id, async (db) => {
        if (!outcome.ok) {
          const result = await review(db, command, 'The broker did not confirm the management action. Reconcile the account before retrying.', 'unknown');
          prepared.row = result.row;
          return;
        }
        await db.query("UPDATE trade_management_commands SET status='executed',finished_at=NOW(),note='Broker confirmed management action.' WHERE id=$1", [command.id]);
        // Do not overwrite the status of a newer edited reply awaiting review.
        await db.query("UPDATE signals SET status='management_executed',needs_review=FALSE,execution_note='Broker confirmed management action.' WHERE user_id=$1 AND id=$2 AND telegram_version_at=$3", [command.user_id, command.signal_id, command.version_at]);
        if (['CLOSE_ALL', 'PARTIAL_CLOSE'].includes(command.intent)) {
          const filled = outcome.filledVolume ?? (outcome.partial ? null : prepared.action.volume);
          if (filled != null) {
            const remaining = Math.max(0, Number((prepared.action.liveVolume - filled).toFixed(8)));
            await db.query("UPDATE trades SET remaining_volume=$3,status=CASE WHEN $3::numeric=0 THEN 'closed' ELSE status END WHERE user_id=$1 AND id=$2", [command.user_id, prepared.trade.id, remaining]);
          }
        }
        if (command.intent === 'CANCEL_PENDING') {
          await db.query("UPDATE trades SET status='cancelled' WHERE user_id=$1 AND id=$2", [command.user_id, prepared.trade.id]);
          await db.query("UPDATE signals SET status='cancelled' WHERE user_id=$1 AND id=$2", [command.user_id, prepared.trade.signal_id]);
        }
        prepared.row = await publicRow(db, command.user_id, command.signal_id);
      });
    }
    if (prepared.updated) onChange(command.user_id, prepared.updated);
    if (prepared.row) onChange(command.user_id, prepared.row);
    notify();
    return { claimed: true };
  }
  return { capture, processOne };
}
