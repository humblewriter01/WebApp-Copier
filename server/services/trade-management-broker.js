import { calculateBreakEvenStop, normalizePositionSide, stableClientId, calculateOrderVolume } from './execution-engine.js';
import { guardQuote } from './execution-defense.js';

/** Prepare against synchronized broker state, never by symbol alone. No side effect until send(). */
export async function prepareManagementAction({ command, trade, trading, token, state, now = Date.now() }) {
  if (state?.link?.connectedToBroker !== true || state?.link?.synchronized !== true) throw new Error('The broker account is not synchronized.');
  const accountId = trade.metaapi_account_id;
  const options = { token, accountId, clientId: stableClientId(command.id, trade.symbol) };
  if (command.intent === 'CANCEL_PENDING') {
    const orders = (state.orders || []).filter((order) => String(order.id ?? order.orderId) === String(trade.broker_order_id));
    if (!trade.broker_order_id || orders.length !== 1 || trade.broker_position_id) throw new Error('No uniquely linked pending order was found.');
    if (orders[0].symbol != null && orders[0].symbol !== trade.symbol) throw new Error('The pending order does not match the linked trade symbol.');
    return { send: () => trading.cancelOrder({ ...options, orderId: String(trade.broker_order_id) }) };
  }
  const positions = (state.positions || []).filter((position) => String(position.id) === String(trade.broker_position_id));
  if (!trade.broker_position_id || positions.length !== 1) throw new Error('No uniquely linked active position was found.');
  const position = positions[0];
  if (position.symbol !== trade.symbol) throw new Error('The broker position does not match the linked trade symbol.');
  const live = Number(position.volume);
  if (!(live > 0)) throw new Error('The linked position has no active volume.');
  const positionId = String(position.id);
  if (command.intent === 'CLOSE_ALL') return { volume: live, liveVolume: live, send: () => trading.closePosition({ ...options, positionId }) };
  const spec = state.specification;
  if (command.intent === 'PARTIAL_CLOSE') {
    const percent = Number(command.percent), original = Number(trade.quantity);
    const step = Number(spec?.volumeStep), min = Number(spec?.minVolume);
    if (!(percent > 0 && percent < 100 && original > 0 && step > 0 && min > 0)) throw new Error('A valid percentage, original volume and broker lot specification are required.');
    const requested = original * percent / 100;
    const volume = Number((min + Math.floor((requested - min + 1e-10) / step) * step).toFixed(8));
    if (volume < min - 1e-10 || live - volume < min - 1e-10) throw new Error('The partial close would violate the minimum close or remaining lot size.');
    calculateOrderVolume({ mode: 'fixed', fixedLotSize: volume, specification: spec, balance: null, riskPercent: null, side: null, entryPrice: null, stopLoss: null, price: null });
    calculateOrderVolume({ mode: 'fixed', fixedLotSize: Number((live - volume).toFixed(8)), specification: spec, balance: null, riskPercent: null, side: null, entryPrice: null, stopLoss: null, price: null });
    return { volume, liveVolume: live, send: () => trading.closePositionPartially({ ...options, positionId, volume }) };
  }
  if (command.intent === 'BREAK_EVEN') {
    const quote = guardQuote({ price: state.price, link: state.link, now });
    if (!quote.ok) throw new Error('A fresh broker quote is required for break-even.');
    const decision = calculateBreakEvenStop({
      side: normalizePositionSide(position.type ?? trade.side), openPrice: position.openPrice,
      bid: state.price?.bid, ask: state.price?.ask, stopLoss: position.stopLoss,
      triggerPoints: 0, offsetPoints: 0, tickSize: spec?.tickSize,
      stopsLevelPoints: spec?.stopsLevel, freezeLevelPoints: spec?.freezeLevel,
    });
    if (decision.action === 'already_beyond') return { noChange: true, send: async () => ({ numericCode: 10009 }) };
    if (decision.action !== 'move') throw new Error(decision.message || 'Break-even is not safe at the current price.');
    return { stopLoss: decision.stopLoss, send: () => trading.modifyPosition({ ...options, positionId, stopLoss: decision.stopLoss }) };
  }
  throw new Error('This management action is unsupported.');
}

export function managementResult(result) {
  const response = result && Object.hasOwn(result, 'result') ? result.result : result;
  if (result?.error) return { ok: false, unknown: true };
  const code = String(response?.stringCode || '');
  const ok = [10009, 10010].includes(Number(response?.numericCode)) || /^TRADE_RETCODE_(?:DONE|DONE_PARTIAL|NO_CHANGES)$/.test(code);
  return { ok, unknown: !ok, partial: Number(response?.numericCode) === 10010 || code === 'TRADE_RETCODE_DONE_PARTIAL',
    filledVolume: Number(response?.filledVolume) > 0 ? Number(response.filledVolume) : null };
}
