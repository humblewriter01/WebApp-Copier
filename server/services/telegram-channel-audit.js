import * as adapter from './telegram-adapter.js';
import { withDeadline } from './schema-sql.js';
import { resolveTelegramChatId, telegramPeerIdsMatch } from './telegram-peer.js';

export const CHANNEL_AUDIT_INTERVAL_MS = 60_000;
export const CHANNEL_AUDIT_PAGE_SIZE = 15;
export const CHANNEL_AUDIT_MAX_PAGES = 2;

/** Independent, bounded freshness check: an empty difference is not proof a channel delivered its posts.
 * Persist a message-ID watermark/continuation, never substitute it for Telegram pts. Original age checks
 * still run in ingest; reject old bodies here as well so a quiet channel cannot create a replay/log storm.
 */
export async function auditRecentChannelMessages({ client, entity, channelId, checkpoint = /** @type {Record<string, any>} */ ({}), ingest,
  maxAgeMs = 15 * 60_000, now = () => Date.now(), shouldStop = () => false, deadlineMs = 8000 }) {
  const previous = checkpoint.recentAudit || {};
  if (!previous.offsetId && Number.isFinite(previous.checkedAt) && now() - previous.checkedAt < CHANNEL_AUDIT_INTERVAL_MS) {
    return { checkpoint, stored: 0, checked: false, partial: false, inspected: 0, historical: 0 };
  }
  let offsetId = Number(previous.offsetId) || 0;
  const minId = Number(previous.messageId) || 0;
  let headId = Number(previous.headId) || minId;
  let stored = 0, inspected = 0, historical = 0;
  const interrupted = () => ({
    checkpoint: offsetId ? { ...checkpoint, recentAudit: { checkedAt: now(), messageId: minId, offsetId, headId } } : checkpoint,
    stored, inspected, historical, checked: Boolean(offsetId), partial: true,
  });
  for (let page = 0; page < CHANNEL_AUDIT_MAX_PAGES; page++) {
    if (shouldStop()) return interrupted();
    const messages = await withDeadline(adapter.getMessages(client, entity, {
      limit: CHANNEL_AUDIT_PAGE_SIZE, minId, ...(offsetId ? { offsetId } : {}),
    }), deadlineMs, 'bounded channel freshness audit');
    const rows = [...messages].sort((a, b) => Number(b.id) - Number(a.id));
    let crossedCutoff = false;
    let lastId = offsetId;
    for (const message of rows) {
      if (shouldStop()) {
        offsetId = lastId;
        return interrupted();
      }
      const id = Number(message.id);
      if (!Number.isSafeInteger(id) || id <= minId || (offsetId && id >= offsetId)) {
        throw new Error('Channel audit returned an invalid/non-advancing message ID');
      }
      if (!telegramPeerIdsMatch(resolveTelegramChatId(message), channelId)) throw new Error('Channel audit returned a message from a different peer');
      headId = Math.max(headId, id);
      lastId = id;
      inspected++;
      const stampMs = Number(message.editDate ?? message.date) * 1000;
      if (!Number.isFinite(stampMs) || stampMs <= 0 || now() - stampMs > maxAgeMs) {
        historical++;
        crossedCutoff = true;
        continue;
      }
      // GetMessages must never cause a username-reassigned channel's posts to be acknowledged as this channel.
      const result = await ingest(message, false);
      if (['SAVE_FAILED', 'PAUSED', 'NO_CLIENT', 'NO_CHAT_ID', 'NOT_MONITORED'].includes(result.reason)) {
        throw new Error(`Channel audit not committed for ${channelId}: ${result.reason}`);
      }
      if (result.stored) stored++;
    }
    const complete = rows.length < CHANNEL_AUDIT_PAGE_SIZE || crossedCutoff;
    if (complete) {
      return { checkpoint: { ...checkpoint, recentAudit: { checkedAt: now(), messageId: headId } }, stored, inspected, historical, checked: true, partial: false };
    }
    if (!lastId || lastId === offsetId) throw new Error('Channel freshness audit made no progress');
    offsetId = lastId;
  }
  // Resume older unseen messages next sweep, without refetching page one after every budget boundary/restart.
  return { checkpoint: { ...checkpoint, recentAudit: { checkedAt: now(), messageId: minId, offsetId, headId } },
    stored, inspected, historical, checked: true, partial: true };
}
