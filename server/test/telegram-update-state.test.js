import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTelegramUpdateStateStore, reconcileChannel } from '../services/telegram-update-state.js';
import { createTelegramListener, readUpdateState, MAX_HISTORY_SYNC_MS } from '../services/telegram-listener.js';
import { shouldLog } from '../services/log-level.js';
import * as gramjs from '../services/telegram-adapter.js';
import * as teleproto from '../services/telegram/teleproto-adapter.ts';

const userId = '5036a3d3-0671-4cbf-9728-e5e3bf1eea9b';
const channel = { channelId: '-1002440709664', username: 'signals', title: 'Signals' };
const state = (pts, seq = 4) => ({ pts, qts: 2, seq, date: 1760000000 + pts });
function database() {
  const data = new Map();
  const calls = [];
  return { data, calls, failWrites: false, async query(sql, params) {
    calls.push({ sql, params });
    const key = JSON.stringify(params.slice(0, 3));
    if (sql.startsWith('SELECT state')) return { rows: data.has(key) ? [{ state: structuredClone(data.get(key)) }] : [] };
    if (sql.startsWith('INSERT INTO telegram_update_states')) {
      if (this.failWrites) throw new Error('database write unavailable');
      const next = JSON.parse(params[3]);
      const previous = data.get(key);
      if (previous && ['pts', 'qts', 'date'].some((field) => (previous[field] || 0) > (next[field] || 0))) {
        assert.match(sql, /WHERE \(telegram_update_states.state->>'pts'\)::bigint <= \(EXCLUDED.state->>'pts'\)::bigint/);
        return { rows: [] };
      }
      data.set(key, next);
      return { rows: [{ state: structuredClone(next) }] };
    }
    if (sql.includes('FROM channels')) return { rows: [channel] };
    if (sql.includes('FROM signals')) return { rows: [] };
    throw new Error(`Unexpected SQL: ${sql}`);
  } };
}
function client(invoke, login = 'same-authorization-key') {
  return { connected: true, session: { save: () => login }, invoke, getEntity: async () => ({ className: 'Channel', id: 2440709664n }) };
}
function listener(db, clients = new Map(), saveSignal = async () => {}) {
  return createTelegramListener({ clients, pool: db, saveSignal, stateStore: createTelegramUpdateStateStore(db), catchUpCooldownMs: 0, catchUpSleep: async () => {} });
}
function message(id) {
  return { id, message: 'BUY EURUSD Entry 1.08 SL 1.07 TP 1.09', date: Math.floor(Date.now() / 1000), peerId: { channelId: 2440709664n } };
}

test('global pts/qts/seq/date persist every real intermediateState slice and survive a fresh process', async () => {
  const db = database();
  const store = createTelegramUpdateStateStore(db);
  const requests = [];
  let slices = 0;
  const first = client(async (request) => {
    if (request.className === 'updates.GetState') return state(120, 6);
    requests.push(request.pts);
    if (++slices === 1) return { className: 'updates.DifferenceSlice', intermediateState: state(110, 5), newMessages: [], otherUpdates: [] };
    assert.equal((await store.read(userId, '', first)).pts, 110, 'first slice is durable before the next RPC');
    return { className: 'updates.Difference', state: state(120, 6), newMessages: [], otherUpdates: [] };
  });
  await store.write(userId, '', first, state(100));
  const result = await listener(db).resyncUpdateState(first, { userId });
  assert.equal(result.action, 'in-sync');
  assert.deepEqual(requests, [100, 110]);
  assert.deepEqual(db.calls.filter(({ sql }) => sql.startsWith('INSERT INTO telegram_update_states')).map(({ params }) => JSON.parse(params[3]).pts), [100, 110, 120], 'each returned page is checkpointed exactly once');
  const saved = await store.read(userId, '', first);
  for (const field of ['pts', 'qts', 'seq', 'date']) assert.equal(saved[field], state(120, 6)[field]);
  // New store, listener, client and empty in-memory state simulate a process restart.
  const rebooted = client(async (request) => {
    if (request.className === 'updates.GetState') return state(120, 6);
    assert.fail('caught-up restart must not request the old global difference');
  });
  assert.equal(readUpdateState(rebooted), null);
  await listener(db).resyncUpdateState(rebooted, { userId });
  assert.equal(readUpdateState(rebooted).pts, 120);
  assert.equal(readUpdateState(rebooted).seq, 6);
});

test('global processing or checkpoint failure never acknowledges a page; retry resumes from committed pts', async () => {
  const db = database();
  const store = createTelegramUpdateStateStore(db);
  const c = client(async (request) => request.className === 'updates.GetState' ? state(120) : {
    className: 'updates.Difference', state: state(120), newMessages: [message(1)], otherUpdates: [],
  });
  await store.write(userId, '', c, state(100));
  const failed = await listener(db, new Map(), async () => { throw new Error('signal insert failed'); }).resyncUpdateState(c, { userId });
  assert.equal(failed.action, 'failed');
  assert.equal((await store.read(userId, '', c)).pts, 100);
  assert.equal(readUpdateState(c).pts, 100);
  db.failWrites = true;
  assert.equal((await listener(db).resyncUpdateState(c, { userId })).action, 'failed');
  assert.equal(readUpdateState(c).pts, 100);
});

test('differenceEmpty persists seq/date while retaining pts/qts and concurrent resyncs share one request', async () => {
  const db = database();
  const store = createTelegramUpdateStateStore(db);
  let calls = 0;
  const c = client(async (request) => {
    if (request.className === 'updates.GetState') return state(100, 5);
    calls++;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(request.pts, 100);
    return { className: 'updates.DifferenceEmpty', date: 1760000300, seq: 5 };
  });
  await store.write(userId, '', c, state(100));
  const l = listener(db);
  await Promise.all([l.resyncUpdateState(c, { userId, force: true }), l.resyncUpdateState(c, { userId, force: true })]);
  assert.equal(calls, 1);
  const saved = await store.read(userId, '', c);
  assert.equal(saved.pts, 100);
  assert.equal(saved.qts, 2);
  assert.equal(saved.seq, 5);
  assert.equal(saved.date, 1760000300);
});

test('production sweep uses durable channel pts on successive sweeps and restart, never getMessages history', async () => {
  const db = database();
  const store = createTelegramUpdateStateStore(db);
  const requested = [];
  let currentPts = 50;
  const makeClient = () => {
    const c = client(async (request) => {
      assert.equal(request.className, 'updates.GetChannelDifference');
      requested.push(request.pts);
      if (request.pts === 50) { currentPts = 51; return { className: 'updates.ChannelDifference', final: true, pts: currentPts, newMessages: [message(1)], otherUpdates: [] }; }
      return { className: 'updates.ChannelDifferenceEmpty', final: true, pts: currentPts };
    });
    c.getMessages = () => assert.fail('sweep must not read weeks-old history');
    return c;
  };
  const c = makeClient();
  await store.write(userId, channel.channelId, c, { pts: 50 });
  let saved = 0;
  const clients = new Map([[userId, { client: c }]]);
  const l = listener(db, clients, async () => { saved++; });
  await l.runCatchUp(userId);
  await l.runCatchUp(userId);
  const rebooted = makeClient();
  await listener(db, new Map([[userId, { client: rebooted }]])).runCatchUp(userId);
  assert.deepEqual(requested, [50, 51, 51]);
  assert.equal(saved, 1);
});

test('first channel sight seeds current pts once; slices commit before proceeding; failures retain prior page', async () => {
  const db = database();
  const store = createTelegramUpdateStateStore(db);
  let mode = 'seed';
  const c = client(async (request) => {
    if (mode === 'seed') {
      assert.equal(request.className, 'channels.GetFullChannel');
      return { fullChat: { pts: 500 } };
    }
    assert.equal(request.className, 'updates.GetChannelDifference');
    if (request.pts === 500) return { className: 'updates.ChannelDifference', final: false, pts: 510, newMessages: [message(1)] };
    assert.equal((await store.read(userId, channel.channelId, c)).pts, 510);
    return { className: 'updates.ChannelDifference', final: true, pts: 520, newMessages: [message(2)] };
  });
  const run = (ingest) => reconcileChannel({ client: c, userId, channel, store, ingest });
  assert.equal((await run(async () => assert.fail('seed must not read history'))).seeded, true);
  mode = 'difference';
  await assert.rejects(run(async (m) => m.id === 2 ? { reason: 'SAVE_FAILED' } : { stored: true }), /not committed/);
  assert.equal((await store.read(userId, channel.channelId, c)).pts, 510);
  await run(async () => ({ stored: true }));
  assert.equal((await store.read(userId, channel.channelId, c)).pts, 520);
});

test('channel TooLong uses dialog.pts; empty results and separate channels/logins keep independent state', async () => {
  const db = database();
  const store = createTelegramUpdateStateStore(db);
  const c = client(async () => ({ className: 'updates.ChannelDifferenceTooLong', final: true, dialog: { pts: 900 }, messages: [] }));
  await store.write(userId, channel.channelId, c, { pts: 50 });
  await store.write(userId, 'another-channel', c, { pts: 123 });
  await reconcileChannel({ client: c, userId, channel, store, ingest: async () => ({ stored: false, reason: 'HISTORICAL' }) });
  assert.equal((await store.read(userId, channel.channelId, c)).pts, 900);
  assert.equal((await store.read(userId, 'another-channel', c)).pts, 123);
  assert.equal(await store.read(userId, '', c), null);
  assert.equal(await store.read('another-user', channel.channelId, c), null);
  assert.equal(await store.read(userId, channel.channelId, client(async () => {}, 'different-login')), null);
  assert.equal(db.calls.some(({ params }) => params.includes('same-authorization-key')), false, 'authorization material is never stored as a cursor key');
});

test('channel request constructors are equivalent across supported drivers', () => {
  for (const adapter of [gramjs, teleproto]) {
    const request = adapter.createChannelDifferenceRequest('signals', 123, 25);
    assert.equal(request.className, 'updates.GetChannelDifference');
    assert.equal(request.pts, 123);
    assert.equal(request.limit, 25);
    assert.equal(request.filter.className, 'ChannelMessagesFilterEmpty');
    assert.equal(adapter.createChannelStateRequest('signals').className, 'channels.GetFullChannel');
  }
});

test('production wires durable state; schema is tenant-owned and logs default to info with debug opt-in', () => {
  const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const schema = readFileSync(new URL('../db.js', import.meta.url), 'utf8');
  assert.match(index, /stateStore: createTelegramUpdateStateStore\(pool\)/);
  assert.match(index, /if \(!shouldLog\(level\)\) return/);
  assert.match(schema, /PRIMARY KEY\(user_id,session_key,channel_id\)/);
  assert.match(schema, /ALTER TABLE telegram_update_states ENABLE ROW LEVEL SECURITY/);
  for (const env of [{}, { NODE_ENV: 'production' }, { LOG_LEVEL: 'invalid' }]) {
    assert.equal(shouldLog('debug', env), false);
    for (const level of ['info', 'warn', 'error']) assert.equal(shouldLog(level, env), true);
  }
  assert.equal(shouldLog('debug', { LOG_LEVEL: 'debug' }), true);
  assert.equal(shouldLog('info', { LOG_LEVEL: 'warn' }), false);
});

test('channel flood wait survives restart without changing pts or hammering the RPC', async () => {
  const db = database();
  const store = createTelegramUpdateStateStore(db);
  const c = client(async () => { throw Object.assign(new Error('FLOOD_WAIT_120'), { errorMessage: 'FLOOD_WAIT_120', seconds: 120 }); });
  await store.write(userId, channel.channelId, c, { pts: 99 });
  const options = { client: c, userId, channel, store, now: () => 1000, ingest: async () => ({ stored: true }) };
  await assert.rejects(reconcileChannel(options), /FLOOD_WAIT/);
  assert.equal((await store.read(userId, channel.channelId, c)).pts, 99);
  const rebooted = client(async () => assert.fail('saved flood wait must stop retries'));
  const result = await reconcileChannel({ ...options, client: rebooted, store: createTelegramUpdateStateStore(db), now: () => 2000 });
  assert.equal(result.throttled, true);
});

test('missing or invalid durable state is never turned into a request from pts zero', async () => {
  const db = database();
  const store = createTelegramUpdateStateStore(db);
  const c = client(async () => assert.fail('invalid saved state must stop before any RPC'));
  await store.write(userId, '', c, { pts: null, qts: 0, seq: 0, date: 1 });
  const result = await listener(db).resyncUpdateState(c, { userId });
  assert.equal(result.action, 'failed');
  assert.equal(readUpdateState(c), null);
});

test('a retired client cannot overwrite newer persisted state with its late difference result', async () => {
  const db = database();
  const store = createTelegramUpdateStateStore(db);
  const c = client(async () => {});
  await store.write(userId, '', c, state(200, 8));
  const durable = await createTelegramUpdateStateStore(db).write(userId, '', client(async () => {}), state(150, 6));
  assert.equal(durable.pts, 200);
  assert.equal((await store.read(userId, '', c)).seq, 8);
});

test('budgeted channel sweeps rotate so every monitored channel gets its durable baseline', async () => {
  const db = database();
  const channels = [1, 2, 3].map((id) => ({ channelId: `-100${id}`, username: `channel${id}` }));
  const query = db.query.bind(db);
  db.query = async (sql, params) => sql.includes('FROM channels') ? { rows: channels } : query(sql, params);
  let clock = Date.now();
  const c = client(async (request) => {
    assert.equal(request.className, 'channels.GetFullChannel');
    clock += 20;
    return { fullChat: { pts: 100 } };
  });
  const l = createTelegramListener({ clients: new Map([[userId, { client: c }]]), pool: db,
    saveSignal: async () => {}, stateStore: createTelegramUpdateStateStore(db), now: () => clock,
    catchUpBudgetMs: 10, catchUpCooldownMs: 0, catchUpSleep: async () => {},
  });
  await l.runCatchUp(userId);
  await l.runCatchUp(userId);
  await l.runCatchUp(userId);
  assert.deepEqual([...db.data.keys()].map((key) => JSON.parse(key)[2]), channels.map((row) => row.channelId));
});

test('first deployment without a checkpoint adopts current global state once, not pts zero', async () => {
  const db = database();
  const c = client(async (request) => {
    assert.equal(request.className, 'updates.GetState');
    return state(900, 42);
  });
  assert.equal((await listener(db).resyncUpdateState(c, { userId })).action, 'state-adopted');
  const saved = await createTelegramUpdateStateStore(db).read(userId, '', c);
  for (const field of ['pts', 'qts', 'seq', 'date']) assert.equal(saved[field], state(900, 42)[field]);
});

test('global TooLong commits the returned pts even when it advanced since the GetState snapshot', async () => {
  const db = database();
  const store = createTelegramUpdateStateStore(db);
  const c = client(async (request) => request.className === 'updates.GetState' ? state(120, 6) : {
    className: 'updates.DifferenceTooLong', pts: 200,
  });
  await store.write(userId, '', c, state(100));
  assert.equal((await listener(db).resyncUpdateState(c, { userId })).action, 'too-long');
  assert.equal((await store.read(userId, '', c)).pts, 200);
});

for (const scope of ['global', 'channel']) {
  test(`${scope} durable replay keeps the 15-minute safety net, rejecting hour/day-old posts without replaying them again`, async () => {
    assert.equal(MAX_HISTORY_SYNC_MS, 15 * 60 * 1000);
    const nowMs = Date.UTC(2026, 10, 26, 12, 0, 0);
    const ages = [MAX_HISTORY_SYNC_MS + 1000, 60 * 60 * 1000, 10 * 24 * 60 * 60 * 1000, 26 * 24 * 60 * 60 * 1000];
    const oldMessages = ages.map((age, index) => ({ ...message(index + 1), date: (nowMs - age) / 1000 }));
    const freshMessage = { ...message(99), date: (nowMs - 5000) / 1000 };
    const db = database();
    const store = createTelegramUpdateStateStore(db);
    const requested = [];
    const makeClient = () => client(async (request) => {
      if (request.className === 'updates.GetState') return state(120, 6);
      requested.push(request.pts);
      if (scope === 'global') {
        assert.equal(request.className, 'updates.GetDifference');
        assert.equal(request.pts, 100, 'only the first run has an outstanding global page');
        return { className: 'updates.Difference', state: state(120, 6), newMessages: [...oldMessages, freshMessage], otherUpdates: [] };
      }
      assert.equal(request.className, 'updates.GetChannelDifference');
      if (request.pts === 120) return { className: 'updates.ChannelDifferenceEmpty', pts: 120, final: true };
      assert.equal(request.pts, 100);
      return { className: 'updates.ChannelDifference', pts: 120, final: true, newMessages: [...oldMessages, freshMessage], otherUpdates: [] };
    });
    const c = makeClient();
    const cursorKey = scope === 'global' ? '' : channel.channelId;
    await store.write(userId, cursorKey, c, scope === 'global' ? state(100) : { pts: 100 });
    const saved = [];
    const logs = [];
    const makeListener = (target) => createTelegramListener({
      clients: new Map([[userId, { client: target }]]), pool: db,
      stateStore: createTelegramUpdateStateStore(db), now: () => nowMs,
      catchUpCooldownMs: 0, catchUpSleep: async () => {},
      log: (level, text, meta) => logs.push({ level, text, meta }),
      saveSignal: async (_userId, _text, meta) => saved.push(meta),
    });
    const run = (target, l) => scope === 'global' ? l.resyncUpdateState(target, { userId }) : l.runCatchUp(userId);
    const result = await run(c, makeListener(c));
    assert.equal(scope === 'global' ? result.action : result.reason, scope === 'global' ? 'difference-applied' : 'DONE');
    assert.deepEqual(saved.map((row) => row.telegramMessageId), [99], 'only the fresh control reaches saveSignal, which owns execution queueing and socket emission');
    assert.equal(saved[0].replayed, true);
    const ignored = logs.filter((entry) => entry.text === 'Historical message ignored');
    assert.equal(ignored.length, ages.length);
    for (const entry of ignored) {
      assert.equal(entry.level, 'debug');
      assert.equal(entry.meta.replayed, true);
      assert.ok(entry.meta.delayMs > MAX_HISTORY_SYNC_MS);
    }
    assert.equal((await store.read(userId, cursorKey, c)).pts, 120, 'intentional age rejections do not leave the same backlog pending');
    // Restart into entirely new client/store/listener objects with the same authorization.
    const rebooted = makeClient();
    await run(rebooted, makeListener(rebooted));
    assert.deepEqual(requested, scope === 'global' ? [100] : [100, 120]);
    assert.equal(saved.length, 1, 'no old message or duplicate fresh signal is saved after restart');
    assert.equal(logs.filter((entry) => entry.text === 'Historical message ignored').length, ages.length, 'the old backlog is not fetched again');
  });
}

test('15-minute cutoff boundary is unchanged for pushed and replayed posts: reject 15m01s, accept exactly 15m', async () => {
  assert.equal(MAX_HISTORY_SYNC_MS, 900_000);
  const nowMs = Date.UTC(2026, 10, 26, 12, 0, 0);
  const db = database();
  const saved = [];
  const l = createTelegramListener({
    clients: new Map(), pool: db, stateStore: createTelegramUpdateStateStore(db), now: () => nowMs,
    saveSignal: async (_userId, _text, meta) => saved.push(meta),
  });
  for (const replayed of [false, true]) {
    const old = { ...message(1), date: (nowMs - MAX_HISTORY_SYNC_MS - 1000) / 1000 };
    assert.deepEqual(await l.ingestMessage(userId, old, { message: old }, { replayed }), { stored: false, reason: 'HISTORICAL' });
  }
  assert.equal(db.calls.length, 0, 'stale messages are rejected before any database access');
  assert.equal(saved.length, 0, 'stale messages never reach the storage/execution/socket entry point');
  for (const replayed of [false, true]) {
    const boundary = { ...message(replayed ? 3 : 2), date: (nowMs - MAX_HISTORY_SYNC_MS) / 1000 };
    assert.equal((await l.ingestMessage(userId, boundary, { message: boundary }, { replayed })).stored, true);
  }
  assert.equal(saved.length, 2, 'the existing inclusive boundary is preserved; other execution safety checks remain separate');
});
