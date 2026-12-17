import test from 'node:test';
import assert from 'node:assert/strict';
import { SeatPool } from '../platform/win32/seat-pool.mjs';

function fixture() {
  const actual = { sid: 'user1', generation: 'g1', hostOnline: true, frameReady: true, session: 1, active: true, driverReady: true, clean: true };
  const calls = [];
  const endpoint = { inspect: async () => actual, call: async tool => calls.push(tool), reset: async () => {} };
  const seat = { id: 'a', generation: 'g1', sid: 'user1', session: 1, endpoint };
  return { pool: new SeatPool('org', [seat]), actual, calls, seat };
}

test('exact tenant and named seat only, exclusive across awaits, stale handles fenced', async () => {
  const {pool, calls} = fixture();
  await assert.rejects(pool.acquire('other','a'));
  await assert.rejects(pool.acquire('org','missing'));
  const first = pool.acquire('org','a');
  await assert.rejects(pool.acquire('org','a'));
  const lease = await first;
  const action = lease.call('observe');
  await assert.rejects(lease.release());
  await action;
  await lease.release();
  const second = await pool.acquire('org','a');
  await assert.rejects(lease.call('observe'));
  await assert.rejects(lease.release());
  await second.release();
  assert.deepEqual(calls, ['observe']);
});
for (const change of [{generation:'g2'}, {hostOnline:false}, {frameReady:false}, {sid:'other'}, {session:2}, {active:false}, {driverReady:false}]) {
  test(`identity or health change isolates before dispatch: ${JSON.stringify(change)}`, async () => {
    const {pool, actual, calls} = fixture();
    const lease = await pool.acquire('org','a');
    Object.assign(actual, change);
    await assert.rejects(lease.call('observe'));
    assert.equal(pool.state('a'), 'isolated');
    assert.deepEqual(calls, []);
  });
}
test('dirty desktop is not lent again', async () => {
  const {pool, actual} = fixture();
  const lease = await pool.acquire('org','a');
  actual.clean = false;
  await assert.rejects(lease.release());
  await assert.rejects(pool.acquire('org','a'));
});
test('rejects Session 0 and duplicate identity', () => {
  const {seat} = fixture();
  assert.throws(() => new SeatPool('org',[{...seat,session:0}]));
  assert.throws(() => new SeatPool('org',[seat,{...seat,id:'b'}]));
});

import { SessionBroker, readiness } from '../platform/win32/session-broker.mjs';

test('no user input: coalesces startup, waits for desktop, Host, driver and frame', async () => {
  const {seat, actual} = fixture();
  let starts = 0;
  const observations = [{session:0}, {active:false}, {hostOnline:false}, {driverReady:false}, {frameReady:false}, {}];
  const endpoint = {ensureDesktop: async () => { starts++; }, inspect: async () => ({...actual, ...observations.shift()})};
  const broker = new SessionBroker({...seat, endpoint});
  const pending = broker.prepare({intervalMs:1});
  assert.equal(broker.prepare(), pending);
  const binding = await pending;
  assert.equal(starts, 1);
  assert.equal(observations.length, 0);
  assert.equal(broker.state, 'ready');
  assert.equal(binding.session, 1);
  const pool = new SeatPool('org', [{id:'a', ...binding, endpoint: seat.endpoint}]);
  await (await pool.acquire('org','a')).release();
});

test('control-plane session and incomplete evidence are never ready', () => {
  const {seat, actual} = fixture();
  assert.equal(readiness(seat,{...actual, session:0}), 'sessionPreparing');
  assert.equal(readiness(seat,{...actual, frameReady:undefined}), 'screenPreparing');
  assert.equal(readiness(seat,null), 'identityMismatch');
});

test('hung provider is cancelled and isolated without retrying creation', async () => {
  const {seat} = fixture();
  let signal;
  seat.endpoint.ensureDesktop = (_, s) => { signal = s; return new Promise(() => {}); };
  const broker = new SessionBroker(seat);
  await assert.rejects(broker.prepare({timeoutMs:20}), /timed out/);
  assert.equal(signal.aborted,true);
  await assert.rejects(broker.prepare(), /isolated/);
});

test('release never resets a replacement desktop', async () => {
  const {pool,actual,seat} = fixture();
  let resets = 0;
  seat.endpoint.reset = async () => { resets++; };
  const lease = await pool.acquire('org','a');
  actual.generation = 'replacement';
  await assert.rejects(lease.release());
  assert.equal(resets,0);
});
