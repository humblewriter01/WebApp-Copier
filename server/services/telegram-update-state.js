import { createHash } from 'node:crypto';
import { withDeadline } from './schema-sql.js';
import { auditRecentChannelMessages } from './telegram-channel-audit.js';
import { telegramPeerIdsMatch } from './telegram-peer.js';
import * as adapter from './telegram-adapter.js';

/** StringSession contains authorization, not update cursors. Bind cursors to that login, never another account. */
export function createTelegramUpdateStateStore(pool) {
  const keys = new WeakMap();
  const keyFor = (client) => {
    if (!keys.has(client)) keys.set(client, createHash('sha256').update(adapter.exportSessionString(client)).digest('hex'));
    return keys.get(client);
  };
  return {
    async read(userId, channelId, client) {
      const { rows } = await pool.query(
        'SELECT state FROM telegram_update_states WHERE user_id=$1 AND session_key=$2 AND channel_id=$3',
        [userId, keyFor(client), channelId],
      );
      return rows[0]?.state || null;
    },
    async write(userId, channelId, client, state) {
      const result = await pool.query(
        `INSERT INTO telegram_update_states(user_id,session_key,channel_id,state) VALUES($1,$2,$3,$4::jsonb)
         ON CONFLICT(user_id,session_key,channel_id) DO UPDATE SET state=EXCLUDED.state,updated_at=NOW()
         WHERE (telegram_update_states.state->>'pts')::bigint <= (EXCLUDED.state->>'pts')::bigint
           AND COALESCE((telegram_update_states.state->>'qts')::bigint,0) <= COALESCE((EXCLUDED.state->>'qts')::bigint,0)
           AND COALESCE((telegram_update_states.state->>'date')::bigint,0) <= COALESCE((EXCLUDED.state->>'date')::bigint,0)
         RETURNING state`,
        [userId, keyFor(client), channelId, JSON.stringify(state)],
      );
      // An old client finishing after its replacement must not move the durable cursor backwards.
      return result.rows[0]?.state || await this.read(userId, channelId, client);
    },
  };
}

/** Checkpoint channel differences, with an independent time/ID-bounded audit for silently missing posts. */
export async function reconcileChannel(options) {
  try {
    return await reconcileChannelImpl(options);
  } catch (error) {
    // History audits and peer resolution must respect the same flood backoff as differences.
    if (/FLOOD_WAIT|SLOW_MODE|SLOWMODE_WAIT|WAIT OF \d+ SECONDS/i.test(`${error.errorMessage || ''} ${error.message || ''}`)) {
      const { store, userId, channel, client, now = () => Date.now() } = options;
      const saved = await store.read(userId, channel.channelId, client);
      const seconds = Number(error.seconds) || Number(`${error.errorMessage || ''} ${error.message || ''}`.match(/(?:FLOOD_WAIT|SLOWMODE_WAIT)_(\d+)/)?.[1]) || 60;
      // A pending seed has no usable pts yet; it exists only to persist Telegram's flood deadline.
      const floodUntil = now() + Math.max(1, seconds) * 1000;
      await store.write(userId, channel.channelId, client, { ...(saved || { pts: 0, seedPending: true }), floodUntil });
    }
    throw error;
  }
}

async function reconcileChannelImpl({ client, userId, channel, store, ingest, limit = 25, maxSteps = 4, deadlineMs = 8000, now = () => Date.now(), shouldStop = () => false, auditRecent = true, maxAgeMs = 15 * 60_000 }) {
  let state = await store.read(userId, channel.channelId, client);
  if (state?.floodUntil > now()) return { stored: 0, partial: true, throttled: true };
  const differenceDeferred = state?.nextDifferenceAt > now();
  const invoke = (request) => withDeadline(adapter.invoke(client, request), deadlineMs, 'channel difference');
  const handles = [channel.username, /^\d+$/.test(String(channel.channelId).replace(/^-100/, ''))
    ? BigInt(String(channel.channelId).replace(/^-100/, '')) : null].filter((handle) => handle != null);
  let entity;
  let resolutionError;
  for (const handle of handles) {
    try {
      const resolved = await withDeadline(adapter.getEntity(client, handle), deadlineMs, 'channel resolution');
      if (resolved?.id != null && !telegramPeerIdsMatch(resolved.id, channel.channelId)) {
        throw new Error('Resolved Telegram peer does not match the monitored channel ID');
      }
      entity = resolved;
      break;
    } catch (error) {
      if (/FLOOD|WAIT/i.test(`${error.errorMessage || ''} ${error.message || ''}`)) throw error;
      resolutionError = error;
    }
  }
  if (!entity) throw resolutionError || new Error('Channel could not be resolved');
  // Legacy basic groups use the account difference, not the channel difference API.
  if (entity.className === 'Chat' || entity.className === 'ChatForbidden') return { stored: 0, partial: false, basicGroup: true };
  let stored = 0;
  const finish = async (result) => {
    if (!auditRecent) return { ...result, stored };
    const audit = await auditRecentChannelMessages({ client, entity, channelId: channel.channelId,
      checkpoint: state, ingest, maxAgeMs, now, shouldStop, deadlineMs });
    if (audit.checked) state = await store.write(userId, channel.channelId, client, audit.checkpoint) || audit.checkpoint;
    return { ...result, stored: stored + audit.stored, partial: result.partial || audit.partial,
      audit: { checked: audit.checked, inspected: audit.inspected, historical: audit.historical, recovered: audit.stored } };
  };
  if (!state || state.seedPending) {
    // Never seed with pts=0 or message IDs. A first login starts at the current channel state.
    const full = await invoke(adapter.createChannelStateRequest(entity));
    const pts = full?.fullChat?.pts;
    if (!Number.isSafeInteger(pts) || pts < 1) throw new Error('Channel state did not include a valid pts');
    state = { pts };
    // Recover only fresh posts on first sight instead of silently skipping everything before the seed.
    // A failed audit must not establish a baseline that hides its unprocessed messages.
    const result = await finish({ partial: false, seeded: true });
    if (!result.audit?.checked) await store.write(userId, channel.channelId, client, state);
    return result;
  }
  if (!Number.isSafeInteger(state.pts) || state.pts < 1) throw new Error('Invalid saved channel pts');
  if (differenceDeferred) return finish({ partial: false, differenceDeferred: true });
  for (let step = 0; step < maxSteps; step++) {
    if (shouldStop()) return { stored, partial: true };
    const answer = await invoke(adapter.createChannelDifferenceRequest(entity, state.pts, limit));
    const kind = String(answer?.className || '');
    if (!/^updates\.ChannelDifference(Empty|TooLong)?$/.test(kind)) throw new Error('Unknown channel difference response');
    const messages = answer.newMessages || answer.messages || [];
    for (const message of messages) {
      if (shouldStop()) return { stored, partial: true };
      const result = await ingest(message, false);
      if (['SAVE_FAILED', 'PAUSED', 'NO_CLIENT'].includes(result.reason)) throw new Error(`Channel capture not committed: ${result.reason}`);
      if (result.stored) stored++;
    }
    for (const update of answer.otherUpdates || []) {
      if (!update.message) continue;
      if (shouldStop()) return { stored, partial: true };
      const result = await ingest(update.message, /Edit/.test(update.className || ''));
      if (['SAVE_FAILED', 'PAUSED', 'NO_CLIENT'].includes(result.reason)) throw new Error(`Channel edit not committed: ${result.reason}`);
      if (result.stored) stored++;
    }
    // TooLong supplies the authoritative state in dialog.pts, not at the top level.
    const pts = answer.pts ?? answer.dialog?.pts;
    if (!Number.isSafeInteger(pts) || pts < state.pts) throw new Error('Invalid channel difference pts');
    if (!answer.final && pts === state.pts) throw new Error('Channel difference made no progress');
    state = { ...state, pts, floodUntil: 0, nextDifferenceAt: 0, ...(answer.timeout > 0 ? { nextDifferenceAt: now() + answer.timeout * 1000 } : {}) };
    state = await store.write(userId, channel.channelId, client, state) || state;
    if (answer.final) return finish({ partial: false });
  }
  return finish({ partial: true });
}
