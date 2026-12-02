import { parseSignal } from './signal-parser.js';

/** Strict reply-only grammar. A quoted suggestion, outcome report, or competing instruction is not authority. */
export function parseTradeManagement(text, replyToMessageId) {
  if (replyToMessageId == null) return null;
  const value = String(text || '').normalize('NFKC').trim().replace(/[.!]+$/, '').replace(/\s+/g, ' ');
  const review = (reason, intent = null) => ({ intent, percent: null, correction: {}, needsReview: true, reason });
  if (/^(?:close(?: (?:all|full))?|exit)$/i.test(value)) return { intent: 'CLOSE_ALL', percent: null, correction: {}, needsReview: false };
  const partial = /^(?:partial close|close)(?:\s+(\d+(?:\.\d+)?)\s*%)$/i.exec(value);
  if (partial) {
    const percent = Number(partial[1]);
    if (!(percent > 0 && percent < 100)) return review('A partial close must specify a percentage greater than zero and less than 100.', 'PARTIAL_CLOSE');
    return { intent: 'PARTIAL_CLOSE', percent, correction: {}, needsReview: false };
  }
  if (/^partial close$/i.test(value)) return review('The partial-close percentage is missing.', 'PARTIAL_CLOSE');
  if (/^(?:move (?:sl|stop loss) to (?:be|break[ -]?even)|secure|(?:set )be)$/i.test(value)) return { intent: 'BREAK_EVEN', percent: null, correction: {}, needsReview: false };
  if (/^cancel (?:the )?(?:pending )?order$/i.test(value)) return { intent: 'CANCEL_PENDING', percent: null, correction: {}, needsReview: false };
  const pieces = value.split(/\s*[,;\n]\s*|\s+(?=(?:SL|TP|ENTRY)\b)/i);
  const correction = {};
  for (const piece of pieces) {
    const match = /^(SL|TP|ENTRY)\s*[:=@]?\s*(\d+(?:\.\d+)?)$/i.exec(piece.trim());
    if (!match || Number(match[2]) <= 0) return review('This reply is not one unambiguous supported management instruction.');
    const key = match[1].toUpperCase();
    if (Object.hasOwn(correction, key)) return review('The reply states the same correction parameter more than once.');
    correction[key] = Number(match[2]);
  }
  if (!Object.keys(correction).length) return review('The reply does not contain a supported command.');
  return { intent: 'SIGNAL_CORRECTION', percent: null, correction, needsReview: false };
}

/** Fill missing parameters only. Never rewrite a queued/executed entry or invent a level. */
export function correctionReading(original, correction) {
  if (!['received', 'unparsed', 'unexecuted'].includes(original.status)) throw new Error('The original signal has already moved into execution; its entry cannot be corrected automatically.');
  const columns = { SL: 'stop_loss', TP: 'take_profit', ENTRY: 'entry_price' };
  const lines = [];
  for (const [label, value] of Object.entries(correction)) {
    const column = columns[label];
    if (!column || !Number.isFinite(value) || value <= 0) throw new Error('The correction contains an unsupported parameter.');
    if (original[column] != null || (label === 'ENTRY' && original.entry_range != null)
      || (label === 'SL' && original.stop_loss_pips != null) || (label === 'TP' && original.take_profit_pips != null)) {
      throw new Error('This correction would replace an existing parameter; review it manually.');
    }
    lines.push(`${label} ${value}`);
  }
  if (!lines.length) throw new Error('The reply supplies no missing parameters.');
  // The original Telegram text is retained verbatim in signals.message. Include earlier reply-supplied
  // levels in the new reading, without dropping the source's news/management safety markers.
  const raw = parseSignal(original.message);
  for (const [label, column] of Object.entries(columns)) {
    const readingKey = { SL: 'stopLoss', TP: 'takeProfit', ENTRY: 'entryPrice' }[label];
    if (raw[readingKey] == null && original[column] != null && Number(original[column]) > 0) {
      lines.unshift(`${label} ${Number(original[column])}`);
    }
  }
  return `${original.message}\n${lines.join('\n')}`;
}
