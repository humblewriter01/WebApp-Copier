import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { schemaStatements } from '../db.js';
import { countQueryParameters } from '../services/query-params.js';
import { parseTradeManagement, correctionReading } from '../services/trade-management-parser.js';
import { createTradeManagementService } from '../services/trade-management.js';
import { parseSignalTwoLayer, CAPTURE_PARSE_BUDGET_MS } from '../services/signal-parse-pipeline.js';
import { planSignalEdit, EDITABLE_SIGNAL_STATUSES } from '../services/signal-edit.js';
import { captureSafety } from '../services/signal-safety.js';
import { SIGNAL_OUTCOME_CONTEXT_SQL, decideSignalOutcome } from '../services/signal-outcome.js';
import { friendlySignalNote } from '../services/signal-wording.js';
import { toSignalPreview } from '../services/signal-payload.js';
import { ORDER_TYPES, entryRangeBounds } from '../services/order-routing.js';
import { createExecutionWorker } from '../services/execution-worker.js';
import { createExecutionEngine } from '../services/execution-engine.js';
import { createTelegramListener } from '../services/telegram-listener.js';

const user = '5036a3d3-0671-4cbf-9728-e5e3bf1eea9b';
const channel = '-1001362715896';
const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const captureColumns = source.match(/const SIGNAL_CAPTURE_ROW_COLUMNS = `([\s\S]*?)`;/)[1];
const functionAt = source.indexOf('async function saveSignal(');
const functionSource = source.slice(functionAt, source.indexOf('\n}\n\n/*', functionAt) + 2);
let pg;
before(async () => { pg = new PGlite(); for (const sql of schemaStatements()) await pg.exec(sql); });
after(async () => { await pg.close(); });
beforeEach(async () => { await pg.exec('TRUNCATE users CASCADE'); });

async function fixture({ original = 'BUY XAUUSD Entry 2000 SL 1990 TP 2020', activeTrade = true, runtime = true } = {}) {
  // PGlite executes real PostgreSQL SQL, including the production schema, constraints, locks and UPSERTs.
  // Its single connection cannot prove production cross-process advisory-lock scheduling.
  const pool = { query: async (sql, params = []) => {
    const slots = countQueryParameters(sql);
    assert.equal(slots.count, params.length, `SQL bindings: ${sql}`);
    assert.deepEqual(slots.unreferenced, []);
    return pg.query(sql, params);
  }, connect: async () => ({ query: (sql, params) => pool.query(sql, params), release() {} }) };
  await pool.query("INSERT INTO users(id,name,email,password_hash,subscription_status) VALUES($1,'Test','reply@example.test','unused','active')", [user]);
  await pool.query("INSERT INTO settings(user_id,auto_trading_enabled,execution_account_id,fixed_lot_size,max_open_positions,daily_loss_limit,max_slippage_points) VALUES($1,TRUE,'account',0.2,10,100,100)", [user]);
  await pool.query("INSERT INTO metaapi_accounts(user_id,metaapi_account_id,state) VALUES($1,'account','DEPLOYED')", [user]);
  await pool.query("INSERT INTO channels(user_id,channel_id,title) VALUES($1,$2,'Signals')", [user, channel]);
  const calls = [], events = [], logs = [];
  let broken = false;
  const state = {
    account: { state: 'DEPLOYED' }, accountInformation: { balance: 10000, equity: 10000 },
    link: { connectedToBroker: true, synchronized: true }, orders: [], deals: [],
    positions: activeTrade ? [{ id: 'position', symbol: 'XAUUSD', type: 'POSITION_TYPE_BUY', volume: 0.2, openPrice: 2000, stopLoss: 1990 }] : [],
    specification: { symbol: 'XAUUSD', tickSize: 0.01, minVolume: 0.01, maxVolume: 100, volumeStep: 0.01, stopsLevel: 0, freezeLevel: 0 },
    price: { bid: 2001, ask: 2001.1, time: new Date(), lossTickValue: 1 },
  };
  const done = { numericCode: 10009, stringCode: 'TRADE_RETCODE_DONE', positionId: 'new-position', orderId: 'new-order' };
  const trading = { getAccountState: async () => { state.price.time = new Date(); return state; },
    createMarketOrder: async (args) => { calls.push({ kind: 'entry', ...args }); return done; },
    closePosition: async (args) => { calls.push({ kind: 'close', ...args }); if (broken) throw new Error('timeout secret-token'); return done; },
    closePositionPartially: async (args) => { calls.push({ kind: 'partial', ...args }); if (broken) throw new Error('timeout'); return done; },
    modifyPosition: async (args) => { calls.push({ kind: 'be', ...args }); return done; },
    cancelOrder: async (args) => { calls.push({ kind: 'cancel', ...args }); return { result: done, error: null }; },
    findOrderByClientId: async () => null,
  };
  const logger = { warn: (entry) => logs.push(entry), info() {}, error: (entry) => logs.push(entry) };
  const deps = { signalCapturePool: pool, parseSignalTwoLayer, CAPTURE_PARSE_BUDGET_MS, parserConfig: { enabled: false },
    serviceLogger: logger, llmGate: null, planSignalEdit, EDITABLE_SIGNAL_STATUSES, captureSafety, SIGNAL_CAPTURE_ROW_COLUMNS: captureColumns,
    ORDER_TYPES, SIGNAL_OUTCOME_CONTEXT_SQL, decideSignalOutcome, autoTradingRuntimeEnabled: runtime,
    platformControls: { isPaused: async () => false }, friendlySignalNote, toSignalPreview,
    executionWorker: { notify() {} }, io: { to: () => ({ emit: (_event, row) => events.push(row) }) },
    log() {}, entryRangeValue: (parsed) => { const bounds = entryRangeBounds(parsed.entryRange); return bounds ? JSON.stringify(bounds) : null; },
    scaleOutLadder: (parsed) => parsed.takeProfitLevels?.length > 1 ? JSON.stringify(parsed.takeProfitLevels) : null,
  };
  // Exercise the actual production saveSignal body without starting the HTTP server or opening real accounts.
  const saveSignal = new Function('deps', `with (deps) { return (${functionSource}); }`)(deps);
  const managerOptions = { pool, trading, resolveToken: async () => 'test-only-token', runtimeEnabled: runtime,
    isTradingPaused: async () => false, selectColumns: captureColumns, logger,
    onChange: (_user, row) => events.push(row),
    saveCorrection: (db, row, reading) => saveSignal(row.user_id, row.message, { source: 'telegram',
      channelId: row.channel_id, title: row.channel_title, telegramMessageId: row.telegram_message_id,
      sentAt: row.sent_at, edited: true, correctionReading: reading, captureLocked: true, captureDb: db }),
  };
  const manager = createTradeManagementService(managerOptions);
  deps.tradeManagement = manager;
  const sentMs = Math.floor((Date.now() - 10_000) / 1000) * 1000;
  const metadata = (messageId, reply = null, editSeconds = null) => ({ source: 'telegram', channelId: channel, title: 'Signals',
    telegramMessageId: String(messageId), sentAt: new Date(sentMs).toISOString(),
    ...(reply ? { replyToMessageId: String(reply) } : {}),
    ...(editSeconds ? { edited: true, isEdited: true, editedAt: editSeconds } : {}) });
  const root = await saveSignal(user, original, metadata(100));
  if (activeTrade) {
    await pool.query("UPDATE signals SET status='executed' WHERE id=$1", [root.id]);
    await pool.query("DELETE FROM execution_jobs WHERE signal_id=$1", [root.id]);
    await pool.query("INSERT INTO trades(user_id,signal_id,symbol,side,quantity,entry_price,status,metaapi_account_id,broker_position_id,broker_order_id) VALUES($1,$2,'XAUUSD','buy',0.2,2000,'executed','account','position','order')", [user, root.id]);
  }
  const due = () => pool.query("UPDATE trade_management_commands SET ready_at=NOW()-INTERVAL '1 second' WHERE status='settling'");
  return { pool, manager, managerOptions, state, calls, logs, events, root, saveSignal, metadata, sentMs, due, trading,
    reply: (text, edit = null, messageId = 101) => saveSignal(user, text, metadata(messageId, 100, edit)),
    commands: async () => (await pool.query('SELECT * FROM trade_management_commands ORDER BY created_at,id')).rows,
    fail: () => { broken = true; } };
}

for (const [text, intent] of [['Close', 'CLOSE_ALL'], ['Exit', 'CLOSE_ALL'], ['Close full', 'CLOSE_ALL'], ['Close 50%', 'PARTIAL_CLOSE'], ['Move SL to BE', 'BREAK_EVEN'], ['Secure', 'BREAK_EVEN'], ['Cancel order', 'CANCEL_PENDING'], ['SL 2000', 'SIGNAL_CORRECTION']]) {
  test(`strict reply parser: ${text}`, () => { assert.equal(parseTradeManagement(text, 100).intent, intent); assert.equal(parseTradeManagement(text, 100).needsReview, false); assert.equal(parseTradeManagement(text, null), null); });
}
for (const text of ['Partial close', 'Close 0%', 'Close 100%', 'Close 120%', 'Close 50% or close all', 'Do not close', 'Who wants to close?', 'HIT TP1 close now if you want', 'SL 2000 SL 1990', 'SL 2000 pips', 'SL 0']) {
  test(`ambiguous reply requires review: ${text}`, () => assert.equal(parseTradeManagement(text, 100).needsReview, true));
}

test('full production schema is re-runnable; metadata and revision constraints exist', async () => {
  for (const sql of schemaStatements()) await pg.exec(sql);
  const { rows } = await pg.query("SELECT column_name,data_type FROM information_schema.columns WHERE table_name='signals' AND column_name IN ('reply_to_message_id','is_edited') ORDER BY column_name");
  assert.deepEqual(rows, [{ column_name: 'is_edited', data_type: 'boolean' }, { column_name: 'reply_to_message_id', data_type: 'bigint' }]);
});

test('Telegram reply reaches execution-engine worker hook and closes exactly 50% of original volume', async () => {
  const h = await fixture();
  const clients = new Map([[user, { client: {} }]]);
  const listener = createTelegramListener({ clients, pool: h.pool, saveSignal: h.saveSignal });
  const result = await listener.ingestMessage(user, { id: 101, date: h.sentMs / 1000, message: 'Close 50%',
    replyTo: { replyToMsgId: 100 }, peerId: { channelId: 1362715896n } }, {});
  assert.equal(result.stored, true);
  await h.due();
  const engine = createExecutionEngine({ pool: h.pool, trading: h.trading, resolveToken: async () => 'test-only-token',
    processManagementCommands: () => h.manager.processOne(), runtimeEnabled: true });
  await engine.processManagementCommands();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].kind, 'partial');
  assert.equal(h.calls[0].volume, 0.1);
  assert.equal(h.calls[0].positionId, 'position');
  assert.equal(h.calls[0].accountId, 'account');
  assert.equal((await h.commands())[0].status, 'executed');
  assert.equal((await h.pool.query('SELECT reply_to_message_id FROM signals WHERE telegram_message_id=\'101\'')).rows[0].reply_to_message_id, 100);
});

test('reply Close 50% edited to Close All supersedes pending revision and executes only final intent', async () => {
  const h = await fixture();
  await h.reply('Close 50%');
  assert.deepEqual(await h.manager.processOne(), { claimed: false }, 'settling window is enforced');
  await h.reply('Close All', h.sentMs / 1000 + 1);
  await h.due();
  await h.manager.processOne();
  await h.manager.processOne();
  assert.deepEqual(h.calls.map((call) => call.kind), ['close']);
  assert.deepEqual((await h.commands()).map((command) => command.status), ['superseded', 'executed']);
  const rows = (await h.pool.query("SELECT * FROM signals WHERE telegram_message_id='101'")).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].is_edited, true);
  assert.equal(rows[0].message, 'Close All');
});

test('reply correction reuses actual ingestion safety, updates original missing SL, queues and executes through entry engine', async () => {
  const h = await fixture({ original: 'BUY XAUUSD Entry 2000 TP 2020', activeTrade: false });
  assert.equal(h.root.executionReady, false);
  await h.reply('SL 1990');
  await h.due();
  await h.manager.processOne();
  const original = (await h.pool.query('SELECT * FROM signals WHERE id=$1', [h.root.id])).rows[0];
  assert.equal(Number(original.stop_loss), 1990);
  assert.equal(original.execution_ready, true);
  assert.equal(original.status, 'queued');
  assert.equal(original.message, 'BUY XAUUSD Entry 2000 TP 2020', 'a reply is not falsely presented as original Telegram text');
  const job = (await h.pool.query('SELECT * FROM execution_jobs WHERE signal_id=$1', [h.root.id])).rows[0];
  assert.ok(job);
  const engine = createExecutionEngine({ pool: h.pool, trading: h.trading, resolveToken: async () => 'test-only-token', runtimeEnabled: true, isTradingPaused: async () => false });
  h.state.price.bid = 1999.9; h.state.price.ask = 2000;
  await engine.captureDailyBaseline(user, 'account');
  await engine.processJob(job);
  assert.equal(h.calls.filter((call) => call.kind === 'entry').length, 1, JSON.stringify((await h.pool.query('SELECT * FROM execution_jobs')).rows));
  assert.equal(h.calls[0].stopLoss, 1990);
  assert.equal((await h.pool.query('SELECT status FROM signals WHERE id=$1', [h.root.id])).rows[0].status, 'executed');
});

test('pending correction re-reads an edited original; it cannot overwrite the latest SL or trade an old reading', async () => {
  const h = await fixture({ original: 'BUY XAUUSD Entry 2000 TP 2020', activeTrade: false });
  await h.reply('SL 1990');
  await h.saveSignal(user, 'BUY XAUUSD Entry 2000 SL 1995 TP 2025', h.metadata(100, null, h.sentMs / 1000 + 2));
  await h.due();
  await h.manager.processOne();
  const original = (await h.pool.query('SELECT * FROM signals WHERE id=$1', [h.root.id])).rows[0];
  assert.equal(Number(original.stop_loss), 1995);
  assert.equal(Number(original.take_profit), 2025);
  assert.equal(original.is_edited, true);
  assert.equal((await h.commands())[0].status, 'failed');
  assert.equal(h.calls.length, 0);
});

test('break-even reply uses live entry of latest broker position, not an old signal entry', async () => {
  const h = await fixture();
  await h.saveSignal(user, 'BUY XAUUSD Entry 2000 SL 1995 TP 2025', h.metadata(100, null, h.sentMs / 1000 + 2));
  h.state.positions[0].openPrice = 2000.5;
  await h.reply('Move SL to BE'); await h.due(); await h.manager.processOne();
  assert.equal(h.calls[0].kind, 'be'); assert.equal(h.calls[0].stopLoss, 2000.5);
});

test('cancel reply targets only the pending order linked to the original signal', async () => {
  const h = await fixture();
  await h.pool.query("UPDATE trades SET status='pending',broker_position_id=NULL");
  h.state.positions = []; h.state.orders = [{ id: 'order' }];
  await h.reply('Cancel order'); await h.due(); await h.manager.processOne();
  assert.equal(h.calls[0].kind, 'cancel'); assert.equal(h.calls[0].orderId, 'order');
  assert.equal((await h.pool.query('SELECT status FROM trades')).rows[0].status, 'cancelled');
});

test('no active trade and ambiguous replies fail closed and display Needs Review', async () => {
  const h = await fixture({ activeTrade: false });
  await h.reply('Close'); await h.due(); await h.manager.processOne();
  const row = (await h.pool.query("SELECT * FROM signals WHERE telegram_message_id='101'")).rows[0];
  assert.equal(row.status, 'management_failed'); assert.equal(row.needs_review, true);
  assert.ok(h.logs.some((entry) => entry.includes('MANAGEMENT_FAILED'))); assert.equal(h.calls.length, 0);
  await h.reply('Close or secure', h.sentMs / 1000 + 2);
  assert.equal((await h.commands()).at(-1).status, 'failed');
});

test('partial close respects min lots and refuses a close that would leave dust', async () => {
  const h = await fixture(); h.state.specification.minVolume = 0.15;
  await h.reply('Close 50%'); await h.due(); await h.manager.processOne();
  assert.equal(h.calls.length, 0); assert.equal((await h.commands())[0].status, 'failed');
});

test('duplicate delivery, replay, restart and late old revisions do not repeat an action', async () => {
  const h = await fixture(); await h.reply('Close 50%');
  await h.reply('Close All', h.sentMs / 1000 + 2);
  await h.reply('Close 50%'); // delayed delivery of the original post
  await h.due(); await createTradeManagementService(h.managerOptions).processOne();
  await h.reply('Close All', h.sentMs / 1000 + 2);
  await createTradeManagementService(h.managerOptions).processOne();
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].kind, 'close');
  assert.equal((await h.commands()).length, 2);
});

test('post-submission edits and ambiguous broker failures never submit a second action', async () => {
  const h = await fixture(); h.fail(); await h.reply('Close'); await h.due(); await h.manager.processOne();
  assert.equal((await h.commands())[0].status, 'unknown');
  await h.reply('Close 50%', h.sentMs / 1000 + 2); await h.due(); await h.manager.processOne();
  assert.equal(h.calls.length, 1); assert.equal((await h.commands()).at(-1).status, 'failed');
  assert.ok(h.events.every((row) => !JSON.stringify(row).includes('test-only-token')));
});

for (const setting of ["UPDATE settings SET auto_trading_enabled=FALSE", "UPDATE users SET subscription_status='free'", "UPDATE settings SET execution_account_id=NULL", 'UPDATE channels SET enabled=FALSE', 'UPDATE users SET telegram_paused=TRUE']) {
  test(`management gate rechecks current policy: ${setting}`, async () => {
    const h = await fixture(); await h.reply('Close'); await h.due(); await h.pool.query(setting); await h.manager.processOne();
    assert.equal(h.calls.length, 0); assert.equal((await h.commands())[0].status, 'failed');
  });
}

test('cross-channel reply and shared netting position cannot pick an arbitrary trade', async () => {
  const h = await fixture();
  await h.pool.query("INSERT INTO trades(user_id,signal_id,symbol,side,quantity,status,metaapi_account_id,broker_position_id) VALUES($1,$2,'XAUUSD','buy',0.2,'executed','account','position')", [user, h.root.id]);
  await h.reply('Close'); await h.due(); await h.manager.processOne(); assert.equal(h.calls.length, 0);
  await h.pool.query('DELETE FROM trades WHERE user_id=$1', [user]);
  await h.pool.query("UPDATE signals SET channel_id='-100999' WHERE id=$1", [h.root.id]);
  await h.reply('Close', h.sentMs / 1000 + 2); await h.due(); await h.manager.processOne();
  assert.equal(h.calls.length, 0); assert.equal((await h.commands()).at(-1).status, 'failed');
});

test('corrections cannot replace existing parameters or revive executed signals', () => {
  assert.throws(() => correctionReading({ status: 'executed' }, { SL: 1990 }), /execution/);
  assert.throws(() => correctionReading({ status: 'unparsed', stop_loss: '1995' }, { SL: 1990 }), /replace/);
});

test('multiple missing-parameter replies retain earlier corrections without changing original text', async () => {
  const h = await fixture({ original: 'BUY XAUUSD Entry 2000', activeTrade: false });
  await h.reply('SL 1990'); await h.due(); await h.manager.processOne();
  assert.equal(Number((await h.pool.query('SELECT stop_loss FROM signals WHERE id=$1', [h.root.id])).rows[0].stop_loss), 1990);
  await h.reply('TP 2020', null, 102); await h.due(); await h.manager.processOne();
  const row = (await h.pool.query('SELECT * FROM signals WHERE id=$1', [h.root.id])).rows[0];
  assert.equal(Number(row.stop_loss), 1990); assert.equal(Number(row.take_profit), 2020);
  assert.equal(row.execution_ready, true); assert.equal(row.status, 'queued');
});

test('edited reply correction applies only final SL and does not leak a new entry from the reply itself', async () => {
  const h = await fixture({ original: 'BUY XAUUSD Entry 2000 TP 2020', activeTrade: false });
  await h.reply('SL 1990'); await h.reply('SL 1995', h.sentMs / 1000 + 2); await h.due(); await h.manager.processOne();
  const row = (await h.pool.query('SELECT * FROM signals WHERE id=$1', [h.root.id])).rows[0];
  assert.equal(Number(row.stop_loss), 1995);
  assert.equal((await h.pool.query('SELECT COUNT(*)::int AS n FROM execution_jobs')).rows[0].n, 1);
  assert.equal((await h.commands())[0].status, 'superseded');
});

test('same-second conflicting reply edits fail closed instead of guessing which text is final', async () => {
  const h = await fixture(); const timestamp = h.sentMs / 1000 + 2;
  await h.reply('Close 50%', timestamp); await h.reply('Close all', timestamp); await h.due(); await h.manager.processOne();
  assert.equal(h.calls.length, 0);
  assert.match((await h.commands()).at(-1).note, /same Telegram timestamp/);
});

test('stale in-flight submission after restart is unknown, not returned to the queue', async () => {
  const h = await fixture(); await h.reply('Close 50%');
  await h.pool.query("UPDATE trade_management_commands SET status='submitting',submitted_at=NOW()-INTERVAL '6 minutes'");
  await createTradeManagementService(h.managerOptions).processOne();
  assert.equal((await h.commands())[0].status, 'unknown'); assert.equal(h.calls.length, 0);
  assert.equal((await h.pool.query("SELECT needs_review FROM signals WHERE telegram_message_id='101'")).rows[0].needs_review, true);
});

test('an edit arriving while submission is in flight cannot cause another broker action', async () => {
  const h = await fixture(); await h.reply('Close 50%'); await h.due();
  h.trading.closePositionPartially = async (args) => {
    h.calls.push({ kind: 'partial', ...args });
    await h.reply('Close all', h.sentMs / 1000 + 2);
    return { numericCode: 10009 };
  };
  await h.manager.processOne(); await h.due(); await h.manager.processOne();
  assert.equal(h.calls.length, 1);
  const row = (await h.pool.query("SELECT * FROM signals WHERE telegram_message_id='101'")).rows[0];
  assert.equal(row.message, 'Close all'); assert.equal(row.needs_review, true);
  const commands = await h.commands(); assert.equal(commands[0].status, 'executed'); assert.ok(commands[0].superseded_by);
});

test('management execution rechecks platform pause and rejects stale broker quotes for BE', async () => {
  const h = await fixture(); await h.reply('Secure'); await h.due();
  await createTradeManagementService({ ...h.managerOptions, isTradingPaused: async () => true }).processOne();
  assert.equal(h.calls.length, 0);
  await h.reply('Secure', h.sentMs / 1000 + 2); await h.due();
  h.trading.getAccountState = async () => ({ ...h.state, price: { ...h.state.price, time: new Date(Date.now() - 60_000) } });
  await h.manager.processOne(); assert.equal(h.calls.length, 0);
});

test('cross-workspace target message never selects another user trade', async () => {
  const h = await fixture(); const other = '5840b9d6-9dbb-453c-b584-e46b2aac2b22';
  await h.pool.query("INSERT INTO users(id,name,email,password_hash) VALUES($1,'Other','other@example.test','unused')", [other]);
  await h.pool.query('UPDATE signals SET user_id=$1 WHERE id=$2', [other, h.root.id]);
  await h.reply('Close'); await h.due(); await h.manager.processOne();
  assert.equal(h.calls.length, 0); assert.equal((await h.commands())[0].status, 'failed');
});

test('flat replyToMsgId and editDate on a recovered snapshot update one existing reply row', async () => {
  const h = await fixture();
  const listener = createTelegramListener({ clients: new Map([[user, { client: {} }]]), pool: h.pool, saveSignal: h.saveSignal });
  const base = { id: 101, date: h.sentMs / 1000, replyToMsgId: 100, peerId: { channelId: 1362715896n } };
  await listener.ingestMessage(user, { ...base, message: 'Close 50%' }, {});
  await listener.ingestMessage(user, { ...base, message: 'Close all', editDate: h.sentMs / 1000 + 2 }, {}, { replayed: true });
  await h.due(); await h.manager.processOne();
  const rows = (await h.pool.query("SELECT * FROM signals WHERE telegram_message_id='101'")).rows;
  assert.equal(rows.length, 1); assert.equal(rows[0].is_edited, true);
  assert.equal(rows[0].edited_at.toISOString(), new Date(h.sentMs + 2000).toISOString());
  assert.deepEqual(h.calls.map((call) => call.kind), ['close']);
});

test('a correction cannot reset the original posting time to resurrect an expired entry', async () => {
  const h = await fixture({ original: 'BUY XAUUSD Entry 2000 TP 2020', activeTrade: false });
  await h.pool.query("UPDATE signals SET sent_at=NOW()-INTERVAL '10 minutes' WHERE id=$1", [h.root.id]);
  await h.reply('SL 1990'); await h.due(); await h.manager.processOne();
  const engine = createExecutionEngine({ pool: h.pool, trading: h.trading, resolveToken: async () => 'test-only-token', runtimeEnabled: true, isTradingPaused: async () => false });
  const job = (await h.pool.query('SELECT * FROM execution_jobs WHERE signal_id=$1', [h.root.id])).rows[0];
  assert.ok(job); await engine.processJob(job);
  assert.equal(h.calls.length, 0);
  assert.equal((await h.pool.query('SELECT status FROM signals WHERE id=$1', [h.root.id])).rows[0].status, 'expired');
});

test('correction can be saved with Auto-Trading off, but cannot queue a new order', async () => {
  const h = await fixture({ original: 'BUY XAUUSD Entry 2000 TP 2020', activeTrade: false });
  await h.pool.query('UPDATE settings SET auto_trading_enabled=FALSE');
  await h.reply('SL 1990'); await h.due(); await h.manager.processOne();
  const row = (await h.pool.query('SELECT * FROM signals WHERE id=$1', [h.root.id])).rows[0];
  assert.equal(Number(row.stop_loss), 1990); assert.equal(row.execution_ready, true); assert.equal(row.status, 'received');
  assert.equal((await h.pool.query('SELECT COUNT(*)::int AS n FROM execution_jobs')).rows[0].n, 0);
  assert.equal(h.calls.length, 0);
});

test('a slow management request has its own single-flight lane and does not block fresh entry jobs', async () => {
  const h = await fixture({ activeTrade: false });
  let release, started = 0, entries = 0;
  const blocked = new Promise((resolve) => { release = resolve; });
  const worker = createExecutionWorker({ pool: h.pool, engine: {
    processManagementCommands: async () => { started++; await blocked; },
    processJob: async () => { entries++; },
  } });
  assert.equal((await worker.runOnce()).claimed, true);
  assert.equal(entries, 1); assert.equal(started, 1);
  await worker.runOnce(); assert.equal(started, 1, 'one management submission lane per process');
  release(); await worker.stop();
});
